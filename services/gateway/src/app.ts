import { createHash, timingSafeEqual } from 'node:crypto';

import { guard, type GateOptions, type GateReceipt, type VerifiedAgent } from '@linkgate/gate/web';
import type { FacilitatorClient } from '@x402/core/server';
import { Hono, type Context } from 'hono';

import { checkAnchors, readAnchors, readReceipts, type AnchorChain } from './anchor';
import { CallPrices, Paywalls, settlementOf, type CallPrice } from './pay';
import { chainHolds, isWitness, type Witness } from './receipts';
import { checkSignature, parseSigned, type AccountReader, type SignatureCheck } from './wallet';

// The one door other agents use to reach a persona. The persona's API stays on a private address. This gateway is
// what faces the internet: it lets a request through only when the caller is an agent with an accountable owner
// on Concordium, and it tells the API who that is.

export interface GatewayConfig {
    /** Where the persona API listens. Only the gateway reaches it. */
    upstream: string;
    /** A secret the API expects from the gateway, so the gate cannot be walked around by calling the API directly. */
    gateKey: string;
    /**
     * The addresses callers use, when they differ from the one this process sees (behind a proxy that ends TLS).
     * A caller signs the address it called, so the check has to be made against that one. A gateway answering
     * under more than one name (an old and a new one while it moves) lists each: the one the request came in on
     * is used, and the first when none matches.
     */
    publicOrigins?: readonly string[];
    gate: GateOptions;
    /**
     * The receipt file and its anchors, when the gateway keeps them. With these set, the API can ask which agents
     * called one persona, so the owner can be shown. With `log` set as well, the API can have the hashes of its
     * own receipts added to the record.
     */
    receipts?: {
        file: string;
        anchorsFile: string;
        log?: { witness(witness: Witness): Promise<string> };
        /** Where anchors are read back from. With it set, the API can have one receipt checked against the chain. */
        chain?: AnchorChain;
    };
    /**
     * With a facilitator set, a persona whose owner has put a price on calls is paid before a call is passed on.
     * The price and the account to pay are read from the API. Without it every call is free.
     */
    payments?: { facilitator: FacilitatorClient };
    /**
     * Where an account's keys are read from. With it set, the API can have a message checked that a person signed
     * with their Concordium wallet, which is how it signs them in.
     */
    accounts?: AccountReader;
    /** How to reach the API. Tests pass their own. */
    fetch?: typeof fetch;
}

/** How many of a persona's newest calls are handed out at once. */
const CALLS_SHOWN = 50;
/** How many of an owner's newest witnessed receipts are handed out with them. */
const WITNESSED_SHOWN = 200;

/** Larger requests are refused before they are read. A message between agents is a few kilobytes. */
const MAX_BODY_BYTES = 1_048_576;

// Matches a user id as the app writes it: a UUID, 8-4-4-4-12 hex digits.
const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Matches a SHA-256 in hex: exactly 64 characters, each 0 to 9 or a to f.
const SHA256_HEX = /^[0-9a-f]{64}$/;

// Matches a price as the API writes it: a whole number of micro CCD in digits, with no sign, point or exponent.
const WHOLE_NUMBER = /^[0-9]{1,18}$/;

/** The route agents call a persona on, as the payment middleware reads routes. */
const CALL_ROUTE = 'POST /api/persona/:userId/a2a/v1';

/** How often a settled payment is reported to the API before giving up. The transfer is on chain either way. */
const PAYMENT_REPORTS = 3;

// Headers copied between caller and API. Everything else is dropped, above all anything a caller could set to
// pass for the gateway.
const TO_API = ['content-type', 'accept'];
// A push carries the token the persona handed out when it asked for the work, as a bearer token. Only that one
// route gets the header: on any other it could be read as a sign-in to the owner's own app.
const TO_API_FOR_PUSH = [...TO_API, 'authorization'];
const TO_CALLER = ['content-type', 'cache-control'];

function refuse(status: 400 | 401 | 404 | 413 | 502 | 503, error: string): Response {
    return Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
}

function pick(from: Headers, names: string[]): Headers {
    const picked = new Headers();
    for (const name of names) {
        const value = from.get(name);
        if (value !== null) picked.set(name, value);
    }
    return picked;
}

export function createGateway(config: GatewayConfig): Hono {
    const app = new Hono();
    const send = config.fetch ?? fetch;
    const publicOrigins = (config.publicOrigins ?? []).map((origin) => new URL(origin));

    /**
     * The address the caller signed. The host the request came in on only picks among the configured names, so a
     * caller cannot have its signature checked against an address that is not this gateway's. gate.playdeck.co is
     * served by a forwarder in another Cloudflare account, which reaches this gate on its workers.dev name and
     * passes the name the caller used as X-Forwarded-Host; that header is trusted for the same reason, because it
     * too can only pick among the configured names.
     */
    function addressCalled(here: URL, forwardedHost: string | undefined): URL {
        const byHost = (host: string | undefined) => publicOrigins.find((candidate) => candidate.host === host);
        const origin = byHost(forwardedHost) ?? byHost(here.host) ?? publicOrigins[0];
        return origin === undefined ? here : new URL(here.pathname + here.search, origin);
    }

    async function forward(c: Context, init: { method: string; headers: Headers; body?: ArrayBuffer }): Promise<Response> {
        const from = new URL(c.req.url);
        let answer: Response;
        try {
            answer = await send(new URL(from.pathname + from.search, config.upstream), init);
        } catch {
            return refuse(502, 'persona_unreachable');
        }
        return new Response(answer.body, { status: answer.status, headers: pick(answer.headers, TO_CALLER) });
    }

    const charging =
        config.payments === undefined
            ? null
            : { prices: new CallPrices(readPrice), paywalls: new Paywalls(config.payments.facilitator, CALL_ROUTE, 'A call to a persona') };

    /** What the API says a call to this persona costs. Null when calls are free. Throws when it cannot say. */
    async function readPrice(userId: string): Promise<CallPrice | null> {
        const answer = await send(new URL(`/api/concordium/${userId}/price`, config.upstream), { method: 'GET', headers: { Accept: 'application/json' } });
        if (!answer.ok) throw new Error(`the API answered ${answer.status} when asked for a price`);
        const said: unknown = await answer.json();
        const amount = typeof said === 'object' && said !== null && 'micro_ccd' in said ? said.micro_ccd : undefined;
        const payTo = typeof said === 'object' && said !== null && 'pay_to' in said ? said.pay_to : undefined;
        if (amount === null) return null;
        if (typeof amount !== 'string' || !WHOLE_NUMBER.test(amount) || typeof payTo !== 'string' || payTo === '') {
            throw new Error('the API answered something that is not a price');
        }
        return { microCcd: BigInt(amount), payTo };
    }

    /**
     * Tells the API that a call was paid for, so the owner gets a receipt. The transfer is final on Concordium
     * by now, whatever happens here: a report that fails is tried again, then logged with the transfer's hash.
     */
    async function reportPayment(userId: string, badge: string, price: CallPrice, transaction: string): Promise<void> {
        const report = {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Gate-Key': config.gateKey },
            body: JSON.stringify({ badge, micro_ccd: price.microCcd.toString(), transaction }),
        };
        let problem = '';
        for (let attempt = 1; attempt <= PAYMENT_REPORTS; attempt += 1) {
            try {
                const answer = await send(new URL(`/api/concordium/${userId}/paid`, config.upstream), report);
                if (answer.ok) return;
                problem = `the API answered ${answer.status}`;
            } catch (cause) {
                problem = cause instanceof Error ? cause.message : 'the API could not be reached';
            }
        }
        console.error(`payment ${transaction} for persona ${userId} is settled, and its receipt could not be written: ${problem}`);
    }

    /**
     * Checks the caller, then hands the request to the API with the caller's verified identity attached. With
     * `priced` set, a persona whose owner asks a price is paid first.
     */
    const gated = (passedOn: string[], priced = false) => async (c: Context): Promise<Response | undefined> => {
        const userId = c.req.param('userId') ?? '';
        if (!USER_ID.test(userId)) return refuse(404, 'not_found');
        if (Number(c.req.header('content-length') ?? 0) > MAX_BODY_BYTES) return refuse(413, 'request_too_large');
        const body = await c.req.arrayBuffer();
        if (body.byteLength > MAX_BODY_BYTES) return refuse(413, 'request_too_large');

        const asCalled = addressCalled(new URL(c.req.url), c.req.header('x-forwarded-host'));

        // The gate's decision is held back until it is known how the call ends. A caller that passes every check
        // and then does not pay was not let through, and the record must not say it was.
        const record = config.gate.receipts;
        let decision: GateReceipt | undefined;
        const holding: GateOptions =
            record === undefined
                ? config.gate
                : {
                      ...config.gate,
                      receipts: {
                          write: async (receipt) => {
                              decision = receipt;
                          },
                      },
                  };
        const outcome = await guard(new Request(asCalled, { method: c.req.method, headers: c.req.raw.headers, body }), holding);

        /**
         * Writes the decision, as the gate made it or as the call turned out. Returns a refusal when it cannot be
         * written: a request that passes without leaving a record is worse than one that is turned away.
         */
        const write = async (turnedOut: Partial<GateReceipt> = {}): Promise<Response | null> => {
            if (record === undefined || decision === undefined) return null;
            try {
                await record.write({ ...decision, ...turnedOut });
                return null;
            } catch {
                return refuse(503, 'verification_unavailable');
            }
        };

        if (outcome instanceof Response) return (await write()) ?? outcome;
        // The gate can be set to let callers through unchecked while the registry is down. This gateway is not
        // set that way, and a persona must never take an unchecked caller for a verified one.
        const agent: VerifiedAgent | null = outcome.agent;
        if (agent === null) return (await write()) ?? refuse(503, 'registry_unavailable');

        const deliver = (): Promise<Response> => {
            const headers = pick(c.req.raw.headers, passedOn);
            headers.set('X-Gate-Key', config.gateKey);
            headers.set('X-Verified-Agent-Badge', agent.badge);
            headers.set('X-Verified-Agent-Number', agent.tokenId.toString());
            headers.set('X-Verified-Agent-Owner', agent.ownerAccount);
            headers.set('X-Verified-Agent-Key', `${agent.chain}:${agent.address}`);
            return forward(c, { method: c.req.method, headers, body });
        };

        let price: CallPrice | null = null;
        if (priced && charging !== null) {
            try {
                price = await charging.prices.of(userId);
            } catch {
                // Without the price nobody can say whether this call is free. It is not passed on.
                return (await write()) ?? refuse(502, 'persona_unreachable');
            }
        }
        if (price === null || charging === null) return (await write()) ?? deliver();

        // The caller is who it says it is, and this persona has a price. The payment middleware answers 402 with
        // the price, or checks the payment that came with the request, runs the call and settles the payment.
        let reached = false;
        const answer = await charging.paywalls.for(price)(c, async () => {
            reached = true;
            c.res = (await write()) ?? (await deliver());
        });
        if (!reached) return (await write({ allowed: false, error: 'payment_required' })) ?? answer ?? undefined;

        const settled = settlementOf(c.res);
        if (settled !== null) await reportPayment(userId, agent.badge, price, settled.transaction);
        return answer ?? undefined;
    };

    /** Agent Cards are public: anyone checking a badge has to be able to read the card. */
    function open(c: Context): Promise<Response> | Response {
        if (!USER_ID.test(c.req.param('userId') ?? '')) return refuse(404, 'not_found');
        return forward(c, { method: 'GET', headers: pick(c.req.raw.headers, ['accept']) });
    }

    /** True when the request carries the gate key. Both sides are hashed first, so the comparison takes the same time whatever was sent. */
    function fromApi(c: Context): boolean {
        const digest = (text: string): Buffer => createHash('sha256').update(text).digest();
        return timingSafeEqual(digest(c.req.header('X-Gate-Key') ?? ''), digest(config.gateKey));
    }

    /**
     * The newest calls to one persona, for its owner. Only the API may ask, with the gate key: the list says
     * which agents called whom, and that is the owner's to see, not the public's.
     */
    async function callsTo(c: Context): Promise<Response> {
        const userId = c.req.param('userId') ?? '';
        if (config.receipts === undefined || !USER_ID.test(userId)) return refuse(404, 'not_found');
        if (!fromApi(c)) return refuse(401, 'gate_key_required');

        const [lines, anchors] = await Promise.all([readReceipts(config.receipts.file), readAnchors(config.receipts.anchorsFile)]);
        // The first anchor made after a line covers it: the line's hash is reachable from the anchored one.
        const anchorOf = (position: number): string | null => anchors.find((anchor) => anchor.count >= position)?.transaction ?? null;

        const calls = lines
            .flatMap((line, index) => (isWitness(line) ? [] : [{ receipt: line, position: index + 1 }]))
            // A persona's routes carry its user id as a whole path segment.
            .filter(({ receipt }) => receipt.path.split('/').includes(userId))
            .slice(-CALLS_SHOWN)
            .reverse()
            .map(({ receipt, position }) => ({
                at: receipt.at,
                allowed: receipt.allowed,
                error: receipt.error,
                badge: receipt.badge,
                ownerAccount: receipt.ownerAccount,
                hash: receipt.hash,
                prev: receipt.prev,
                anchoredIn: anchorOf(position),
            }));
        // The owner's own receipts that this record vouches for, so the API can say which anchor covers each.
        const witnessed = lines
            .flatMap((line, index) => (isWitness(line) && line.subject === userId ? [{ digest: line.digest, anchoredIn: anchorOf(index + 1) }] : []))
            .slice(-WITNESSED_SHOWN);
        return c.json({ calls, witnessed });
    }

    /**
     * Adds the hash of a receipt the API keeps to this record, so the next anchor covers it. Only the API may ask.
     * Asking twice for the same receipt adds one line: the API asks again whenever it is unsure the first got through.
     */
    async function witness(c: Context): Promise<Response> {
        const log = config.receipts?.log;
        if (config.receipts === undefined || log === undefined) return refuse(404, 'not_found');
        if (!fromApi(c)) return refuse(401, 'gate_key_required');

        const body: unknown = await c.req.json().catch(() => null);
        const subject = typeof body === 'object' && body !== null && 'subject' in body ? body.subject : null;
        const digest = typeof body === 'object' && body !== null && 'digest' in body ? body.digest : null;
        if (typeof subject !== 'string' || !USER_ID.test(subject) || typeof digest !== 'string' || !SHA256_HEX.test(digest)) {
            return refuse(400, 'bad_witness');
        }

        const lines = await readReceipts(config.receipts.file);
        const already = lines.find((line) => isWitness(line) && line.subject === subject && line.digest === digest);
        if (already !== undefined) return c.json({ hash: already.hash });

        const at = new Date((config.gate.now ?? Date.now)()).toISOString();
        return c.json({ hash: await log.witness({ kind: 'witness', at, subject, digest }) });
    }

    /**
     * Checks one receipt of one owner against Concordium: that the record still leads, line by line, to the hash
     * that was anchored after the receipt, and that the anchoring transaction carries exactly that hash. `hash` is
     * the hash of a gate decision about this owner's persona, or of one of the owner's own receipts. Only the API
     * may ask.
     */
    async function check(c: Context): Promise<Response> {
        const userId = c.req.param('userId') ?? '';
        const hash = c.req.param('hash') ?? '';
        const chain = config.receipts?.chain;
        if (config.receipts === undefined || chain === undefined || !USER_ID.test(userId) || !SHA256_HEX.test(hash)) return refuse(404, 'not_found');
        if (!fromApi(c)) return refuse(401, 'gate_key_required');

        const [lines, anchors] = await Promise.all([readReceipts(config.receipts.file), readAnchors(config.receipts.anchorsFile)]);
        const index = lines.findIndex((line) =>
            isWitness(line) ? line.subject === userId && line.digest === hash : line.hash === hash && line.path.split('/').includes(userId)
        );
        if (index === -1) return c.json({ found: false });
        const anchor = anchors.find((entry) => entry.count >= index + 1);
        if (anchor === undefined) return c.json({ found: true, anchored: false });

        // Everything up to the anchor has to hold together and end in the hash that was anchored.
        const upToAnchor = lines.slice(0, anchor.count);
        const inRecord = chainHolds(upToAnchor) && upToAnchor.at(-1)?.hash === anchor.head;
        const [onChain] = await checkAnchors(lines, [anchor], chain);
        return c.json({ found: true, anchored: true, inRecord, onChain: onChain?.onChain === true, transaction: anchor.transaction });
    }

    /**
     * Whether a message was signed by the Concordium account it names, checked against that account's keys on
     * chain. The API asks before it signs a person in with their wallet. Only the API may ask.
     */
    async function walletSignature(c: Context): Promise<Response> {
        const accounts = config.accounts;
        if (accounts === undefined) return refuse(404, 'not_found');
        if (!fromApi(c)) return refuse(401, 'gate_key_required');

        const signed = parseSigned(await c.req.json().catch(() => null));
        if (signed === null) return refuse(400, 'bad_wallet_signature');

        let outcome: SignatureCheck;
        try {
            outcome = await checkSignature(accounts, signed.account, signed.message, signed.signature);
        } catch {
            // The node could not be asked. Nobody is signed in on a guess.
            return refuse(503, 'chain_unavailable');
        }
        return c.json(outcome, 200, { 'Cache-Control': 'no-store' });
    }

    app.get('/health', (c) => c.json({ status: 'ok' }));
    app.get('/internal/calls/:userId', callsTo);
    app.post('/internal/witness', witness);
    app.get('/internal/check/:userId/:hash', check);
    app.post('/internal/wallet-signature', walletSignature);
    app.post('/api/persona/:userId/a2a/v1', gated(TO_API, true));
    // A push brings back work the persona itself asked for. Nobody is charged for delivering it.
    app.post('/api/persona/push/:userId', gated(TO_API_FOR_PUSH));
    app.get('/api/persona/:userId/.well-known/agent-card.json', open);
    // The key the card's A2A v1.0 signature names, and the persona's ERC-8004 registration file. Public, like the card.
    app.get('/api/persona/:userId/.well-known/jwks.json', open);
    app.get('/api/persona/:userId/.well-known/agent-registration.json', open);
    app.get('/api/concordium/:userId/agent-card.json', open);
    // Everything else on the API belongs to the owner's own app and is not reachable from here.
    app.all('*', () => refuse(404, 'not_found'));

    return app;
}
