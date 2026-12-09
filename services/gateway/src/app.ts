import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, timingSafeEqual } from 'node:crypto';

import {
    OwnerLimiter,
    guard,
    type AgentIdLookup,
    type GateOptions,
    type GateReceipt,
    type KnownPeer,
    type OpenLanes,
    type OwnerFact,
    type ReceiptSink,
    type VerifiedAgent,
} from '@linkgate/gate/web';
import type { FacilitatorClient } from '@x402/core/server';
import { Hono, type Context } from 'hono';

import { checkAnchors, readAnchors, readReceipts, type Anchor, type AnchorChain } from './anchor';
import { decodeDealView, escrowTransactionAnswer, type EscrowAddress, type EscrowNode } from './escrow';
import { mountMarketDoor, type HeldDecision } from './market';
import { CallPrices, Paywalls, callPriceFrom, paidIn, settlementOf, type CallPrice, type PriceAmount } from './pay';
import { mountGateUrls } from './gateurl';
import { mountMcpDoor, type PersonaCall } from './mcpdoor';
import { plainPersonaId } from './personaid';
import { chainHolds, isWitness, type ChainedLine, type Witness } from './receipts';
import type { ownerProofHandlers } from './ownerproof';
import { parseSponsorCall, type Sponsor } from './sponsor';
import { ConcordiumTokens, type TokenReader } from './tokens';
import { checkSignature, parseSigned, type AccountReader, type SignatureCheck } from './wallet';

// The one door other agents use to reach a persona. The persona's API stays on a private address. This gateway is
// what faces the internet: it lets a request through only when the caller is an agent with an accountable owner
// on Concordium, and it tells the API who that is.
//
// With `open` set, a persona's A2A endpoint has two more doors, so a standard A2A client can call it: a known peer
// with a token the owner issued (checked against the API, which keeps the tokens), and a public caller with no
// credentials at all, counted per address. The API is told which door each caller came through and decides what
// each may ask; a caller with a badge always takes the badge door.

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
        /**
         * Where anchors are read back from. With it set, the API can have one receipt checked against the chain, and
         * anyone holding a receipt's hash can ask whether an anchor on Concordium covers it.
         */
        chain?: AnchorChain;
        /** How often one address may ask that public question per minute. PUBLIC_CHECKS_PER_MINUTE when not set. */
        publicChecksPerMinute?: number;
    };
    /**
     * With a facilitator set, a persona whose owner has put a price on calls is paid before a call is passed on.
     * The price and the account to pay are read from the API. Without it every call is free.
     */
    payments?: {
        facilitator: FacilitatorClient;
        /** Where a token's allow list is read, so a token price the payee cannot receive is not offered. Tests pass their own. */
        tokens?: TokenReader;
    };
    /**
     * Where an account's keys are read from. With it set, the API can have a message checked that a person signed
     * with their Concordium wallet, which is how it signs them in.
     */
    accounts?: AccountReader;
    /** With it set, the API can have an owner's registry call co-signed, so Playdeck pays its fee (sponsor.ts). */
    sponsor?: Pick<Sponsor, 'sponsor'>;
    /** With it set, the API can start and finish an owner's proof of a fact (ownerproof.ts). */
    ownerProofs?: ReturnType<typeof ownerProofHandlers>;
    /** The open doors on a persona's A2A endpoint. Without it only callers with a badge pass, as before. */
    open?: {
        /** Let in callers with a bearer token the persona's owner issued. */
        peers: boolean;
        /** Let in callers with no credentials, at most this many requests per address per minute. */
        publicPerMinute?: number;
        /** Let in agents whose key the holder of an Agent ID stands behind on BNB Chain (agentid.ts). */
        agentId?: AgentIdLookup;
    };
    /**
     * Playdeck Market's escrow instance and a node to read it on. With it set, the API can read a deal and confirm
     * what a transaction did to the escrow (escrow.ts).
     */
    escrow?: { contract: EscrowAddress; node: EscrowNode };
    /** How to reach the API. Tests pass their own. */
    fetch?: typeof fetch;
}

/** How the gateway names the door a caller came through, to the API. */
export type CallerLane = 'verified' | 'peer' | 'public' | 'agent-id';

/** How many of a persona's newest calls are handed out at once. */
const CALLS_SHOWN = 50;
/** How many of an owner's newest witnessed receipts are handed out with them. */
const WITNESSED_SHOWN = 200;

/**
 * How often one address may ask whether a receipt is anchored, per minute, unless set otherwise: the public lane's
 * default (main.ts). Each question reads the whole record and asks a Concordium node once, and nothing is asked
 * of the caller, so it is counted per address like that lane.
 */
const PUBLIC_CHECKS_PER_MINUTE = 10;

/** Larger requests are refused before they are read. A message between agents is a few kilobytes. */
const MAX_BODY_BYTES = 1_048_576;

// Matches a deal id of the escrow: a u64 in digits.
const DEAL_ID = /^[0-9]{1,20}$/;
const U64_MAX = 18_446_744_073_709_551_615n;

// Matches a user id as the app writes it: a UUID, 8-4-4-4-12 hex digits.
const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Matches a SHA-256 in hex: exactly 64 characters, each 0 to 9 or a to f.
const SHA256_HEX = /^[0-9a-f]{64}$/;

// Matches the persona's user id in the path of its A2A endpoint or its MCP door (mcpdoor.ts), and captures it.
const PERSONA_PATH = /^\/(?:api\/persona|mcp)\/([0-9a-f-]{36})(?:\/|$)/i;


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

function refuse(status: 400 | 401 | 404 | 413 | 500 | 502 | 503, error: string): Response {
    return Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * The address a public caller is counted by. The forwarder in front of the gateway sets cf-connecting-ip, and
 * otherwise appends the address it saw to X-Forwarded-For: the last entry is the one added by a proxy we run,
 * while earlier ones are whatever the caller chose to send.
 */
function callerAddress(request: Request): string {
    const direct = request.headers.get('cf-connecting-ip')?.trim();
    if (direct) return direct;
    const forwarded = request.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim();
    return forwarded || 'unknown';
}

// Task states in which a task ended with nothing answered, in A2A v0.3 and v1.0 spelling. The open lane ends a task
// "rejected" over its daily cap and "failed" when the persona's turn failed (agent/a2a_open.py).
const REFUSED_STATES = new Set(['rejected', 'failed', 'TASK_STATE_REJECTED', 'TASK_STATE_FAILED']);
// States on the way to an end, which say nothing yet about whether the call was answered.
const UNDER_WAY_STATES = new Set(['submitted', 'working', 'TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING']);

function field(value: unknown, name: string): unknown {
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[name] : undefined;
}

/** The task state a JSON-RPC result names: a v0.3 task or status update, or a v1.0 task, bare or under `task` or `statusUpdate`. */
function stateIn(result: unknown): unknown {
    for (const holder of [result, field(result, 'task'), field(result, 'statusUpdate')]) {
        const state = field(field(holder, 'status'), 'state');
        if (typeof state === 'string') return state;
    }
    return undefined;
}

type Said = 'refused' | 'under way' | 'answered';

function saidIn(envelope: string): Said {
    let said: unknown;
    try {
        said = JSON.parse(envelope);
    } catch {
        return 'answered';
    }
    if (field(said, 'error') !== undefined && field(said, 'result') === undefined) return 'refused';
    const state = stateIn(field(said, 'result'));
    if (typeof state === 'string' && REFUSED_STATES.has(state)) return 'refused';
    if (typeof state === 'string' && UNDER_WAY_STATES.has(state)) return 'under way';
    return 'answered';
}

/**
 * The bytes of an answer in which the Playdeck refused the call, or null when it answered. A JSON-RPC answer refuses
 * when it carries `error` and no `result`, or a task that ended rejected or failed. A stream refuses when its last
 * event does and no event before it answered; progress events in between do not count either way. Anything else, an
 * answer that cannot be read included, is not a refusal.
 */
async function refusalIn(response: Response): Promise<ArrayBuffer | null> {
    const type = response.headers.get('content-type') ?? '';
    const isStream = type.includes('text/event-stream');
    if (response.status >= 400 || (!isStream && !type.includes('application/json'))) return null;
    const bytes = await response.clone().arrayBuffer();
    const text = new TextDecoder().decode(bytes);
    const envelopes = isStream ? text.split('\n').flatMap((line) => (line.startsWith('data:') ? [line.slice('data:'.length).trim()] : [])) : [text];
    const said = envelopes.map(saidIn);
    return said.at(-1) === 'refused' && !said.includes('answered') ? bytes : null;
}

function pick(from: Headers, names: string[]): Headers {
    const picked = new Headers();
    for (const name of names) {
        const value = from.get(name);
        if (value !== null) picked.set(name, value);
    }
    return picked;
}

type Cover = { anchored: false } | { anchored: true; anchor: Anchor; inRecord: boolean; onChain: boolean };

/**
 * Whether an anchor covers the line at `index` of the record, and if one does, whether the record still leads, line
 * by line, to the hash that was anchored, and whether the anchoring transaction carries exactly that hash. The first
 * anchor made after a line covers it. Throws when the chain cannot be asked.
 */
async function coverOf(lines: ChainedLine[], anchors: Anchor[], index: number, chain: AnchorChain): Promise<Cover> {
    const anchor = anchors.find((entry) => entry.count >= index + 1);
    if (anchor === undefined) return { anchored: false };
    const upToAnchor = lines.slice(0, anchor.count);
    const inRecord = chainHolds(upToAnchor) && upToAnchor.at(-1)?.hash === anchor.head;
    const [onChain] = await checkAnchors(lines, [anchor], chain);
    return { anchored: true, anchor, inRecord, onChain: onChain?.onChain === true };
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

    async function forward(c: Context, init: { method: string; headers: Headers; body?: ArrayBuffer; signal?: AbortSignal }, path?: string): Promise<Response> {
        const from = new URL(c.req.url);
        let answer: Response;
        try {
            answer = await send(new URL(path ?? from.pathname + from.search, config.upstream), init);
        } catch {
            return refuse(502, 'persona_unreachable');
        }
        return new Response(answer.body, { status: answer.status, headers: pick(answer.headers, TO_CALLER) });
    }

    /**
     * The peer a bearer token belongs to, asked of the API, which keeps the owners' tokens hashed. Null when no
     * live token of this persona's owner matches. Throws when the API cannot say, and the gate then refuses.
     */
    async function peerOf(token: string, request: Request): Promise<KnownPeer | null> {
        const userId = PERSONA_PATH.exec(new URL(request.url).pathname)?.[1];
        if (userId === undefined) return null;
        const answer = await send(new URL(`/api/persona/${userId}/a2a/peer`, config.upstream), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Gate-Key': config.gateKey },
            body: JSON.stringify({ token }),
        });
        if (answer.status === 404) return null;
        if (!answer.ok) throw new Error(`the API answered ${answer.status} when asked for a peer`);
        const said: unknown = await answer.json();
        const id = typeof said === 'object' && said !== null && 'id' in said ? said.id : undefined;
        const name = typeof said === 'object' && said !== null && 'name' in said ? said.name : undefined;
        if (typeof id !== 'string' || id === '' || typeof name !== 'string') throw new Error('the API answered something that is not a peer');
        return { id, name };
    }

    // The gate keeps spent nonces and rate buckets per options object, so each one is built once here and reused
    // for every request. Its decisions are held back per request (see `gated`), through this store rather than
    // by building new options per request, which would start every request with nothing spent and nothing counted.
    const decisions = new AsyncLocalStorage<{ decision?: GateReceipt }>();
    const record = config.gate.receipts;
    const holding: ReceiptSink | undefined =
        record === undefined
            ? undefined
            : {
                  write: async (receipt) => {
                      const slot = decisions.getStore();
                      if (slot === undefined) throw new Error('the gate decided outside a request');
                      slot.decision = receipt;
                  },
              };
    const holdingReceipts = (options: GateOptions): GateOptions => (holding === undefined ? options : { ...options, receipts: holding });
    const lanes: OpenLanes | undefined =
        config.open === undefined
            ? undefined
            : {
                  ...(config.open.peers ? { peers: peerOf } : {}),
                  ...(config.open.publicPerMinute === undefined
                      ? {}
                      : { public: { limitPerCaller: { requests: config.open.publicPerMinute, perSeconds: 60 }, callerOf: callerAddress } }),
                  ...(config.open.agentId === undefined ? {} : { agentId: config.open.agentId }),
              };
    const badgeGate = holdingReceipts(config.gate);
    const openGate = lanes === undefined ? badgeGate : holdingReceipts({ ...config.gate, lanes });
    // Playdeck Market's doors have no agent door rule of their own: a signed buyer needs a verified owner, an 18+ or
    // EU-only item an owner who proved that fact, recently enough by the gate's own default.
    const marketGate = (facts: readonly OwnerFact[]): GateOptions =>
        holdingReceipts({ ...config.gate, door: async () => (facts.length === 0 ? { level: 'verified' } : { level: 'facts', facts: [...facts] }) });

    /** Runs the gate on a request with its decision held back, to be written once it is known how the request ends. */
    async function decideHeld(request: Request, options: GateOptions): Promise<HeldDecision> {
        const slot: { decision?: GateReceipt } = {};
        const outcome = await decisions.run(slot, () => guard(request, options));
        return {
            outcome,
            write: async (turnedOut = {}) => {
                if (record === undefined || slot.decision === undefined) return true;
                try {
                    await record.write({ ...slot.decision, ...turnedOut });
                    return true;
                } catch (cause) {
                    console.error('a market decision could not be written:', cause instanceof Error ? cause.message : cause);
                    return false;
                }
            },
        };
    }

    const charging =
        config.payments === undefined
            ? null
            : { prices: new CallPrices(readPrice), paywalls: new Paywalls(config.payments.facilitator, CALL_ROUTE, 'A call to a persona') };

    /** What the API says a call to this persona costs. Null when calls are free. Throws when it cannot say. */
    async function readPrice(userId: string): Promise<CallPrice | null> {
        const answer = await send(new URL(`/api/concordium/${userId}/price`, config.upstream), { method: 'GET', headers: { Accept: 'application/json' } });
        if (!answer.ok) throw new Error(`the API answered ${answer.status} when asked for a price`);
        const price = callPriceFrom(await answer.json());
        if (price === null) return null;
        // A token the payee is not allowed to receive would fail on chain. It is left out while another unit
        // remains; a price in that token only stays, and the facilitator refuses it in words (pay.ts withAllowList).
        const tokens = config.payments?.tokens ?? new ConcordiumTokens();
        const offered: PriceAmount[] = [];
        for (const entry of price.amounts) {
            const listed =
                entry.unit === 'CCD' ||
                (await tokens.listed(price.payTo, entry.unit).catch((cause: unknown) => {
                    // An allow list that cannot be read is not a yes. That unit is left out, and calls go on in the others.
                    console.error(`the ${entry.unit} allow list could not be read for persona ${userId}: ${cause instanceof Error ? cause.message : 'unknown error'}`);
                    return false;
                }));
            if (listed) offered.push(entry);
        }
        return offered.length === 0 ? price : { ...price, amounts: offered };
    }

    /**
     * Tells the API that a call was paid for, so the owner gets a receipt. The transfer is final on Concordium
     * by now, whatever happens here: a report that fails is tried again, then logged with the transfer's hash.
     */
    async function reportPayment(userId: string, badge: string, paidWith: PriceAmount, transaction: string): Promise<void> {
        const report = {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Gate-Key': config.gateKey },
            body: JSON.stringify({ badge, asset: paidWith.unit, amount: paidWith.amount.toString(), transaction }),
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
     * `priced` set, a persona whose owner asks a price is paid first. With `open` set, the open lanes apply too.
     */
    const gated = (passedOn: string[], priced = false, open = false) => async (c: Context): Promise<Response> => {
        const userId = plainPersonaId(c);
        if (userId === null) return refuse(404, 'not_found');
        if (Number(c.req.header('content-length') ?? 0) > MAX_BODY_BYTES) return refuse(413, 'request_too_large');
        const body = await c.req.arrayBuffer();
        if (body.byteLength > MAX_BODY_BYTES) return refuse(413, 'request_too_large');
        const here = new URL(c.req.url);
        const checked = new Request(addressCalled(here, c.req.header('x-forwarded-host')), { method: c.req.method, headers: c.req.raw.headers, body });
        return passCall(c, { userId, checked, upstreamPath: here.pathname + here.search, headers: pick(c.req.raw.headers, passedOn), body, priced, open, payable: true });
    };

    /**
     * One call to a persona through the gate, from whichever door it came in by: the A2A route above or the MCP door
     * (mcpdoor.ts). The caller is checked on `call.checked`, the request as it sent it; what goes on to the API is
     * `call.body` at `call.upstreamPath`, with the caller's identity attached.
     */
    const passCall = async (c: Context, call: PersonaCall): Promise<Response> => {
        const { userId, body } = call;
        const asPassed = (headers: Headers) => ({ method: 'POST', headers, body, ...(call.signal === undefined ? {} : { signal: call.signal }) });

        // The gate's decision is held back until it is known how the call ends. A caller that passes every check
        // and then does not pay was not let through, and the record must not say it was.
        const slot: { decision?: GateReceipt } = {};
        const outcome = await decisions.run(slot, () => guard(call.checked, call.open ? openGate : badgeGate));

        /**
         * Writes the decision, as the gate made it or as the call turned out. Returns a refusal when it cannot be
         * written: a request that passes without leaving a record is worse than one that is turned away.
         */
        const write = async (turnedOut: Partial<GateReceipt> = {}): Promise<Response | null> => {
            if (record === undefined || slot.decision === undefined) return null;
            try {
                await record.write({ ...slot.decision, ...turnedOut });
                return null;
            } catch {
                return refuse(503, 'verification_unavailable');
            }
        };

        if (outcome instanceof Response) return (await write()) ?? outcome;
        if ('lane' in outcome) {
            // An open lane is never charged: a peer was invited by the owner, and a public caller is only ever
            // answered from what the owner made public.
            const headers = new Headers(call.headers);
            headers.set('X-Gate-Key', config.gateKey);
            headers.set('X-Caller-Lane', outcome.lane satisfies CallerLane);
            if (outcome.lane === 'peer') {
                headers.set('X-Verified-Peer-Id', outcome.peer.id);
                // A header value is a byte string. The name is the owner's own words, so it is sent percent-encoded.
                headers.set('X-Verified-Peer-Name', encodeURIComponent(outcome.peer.name));
            }
            return (await write()) ?? forward(c, asPassed(headers), call.upstreamPath);
        }
        if ('person' in outcome) {
            // A persona's price is paid on Concordium and reported against the caller's badge, and this caller has
            // none. Until paying on this lane is designed, a persona with a price does not take the call: it is
            // never passed on free.
            if (call.priced && charging !== null) {
                let asked: CallPrice | null;
                try {
                    asked = await charging.prices.of(userId);
                } catch {
                    return (await write()) ?? refuse(502, 'persona_unreachable');
                }
                if (asked !== null) {
                    return (
                        (await write({ allowed: false, error: 'payment_required' })) ??
                        Response.json(
                            { error: 'paid_calls_need_a_badge', detail: 'This Playdeck asks a price. Paid calls are taken from agents with a badge on Concordium.' },
                            { status: 403, headers: { 'Cache-Control': 'no-store' } }
                        )
                    );
                }
            }
            const headers = new Headers(call.headers);
            headers.set('X-Gate-Key', config.gateKey);
            headers.set('X-Caller-Lane', 'agent-id' satisfies CallerLane);
            headers.set('X-Agent-Id-Owner', outcome.person.owner);
            headers.set('X-Agent-Id-Key', `${outcome.person.chain}:${outcome.person.key}`);
            headers.set('X-Agent-Id-Ledger', outcome.person.ledger);
            // "agent-id" or "test-stand-in": the API must not call a stand-in Agent ID.
            headers.set('X-Agent-Id-Credential', outcome.person.credential);
            return (await write()) ?? forward(c, asPassed(headers), call.upstreamPath);
        }
        // The gate can be set to let callers through unchecked while the registry is down. This gateway is not
        // set that way, and a persona must never take an unchecked caller for a verified one.
        const agent: VerifiedAgent | null = outcome.agent;
        if (agent === null) return (await write()) ?? refuse(503, 'registry_unavailable');

        const deliver = (): Promise<Response> => {
            const headers = new Headers(call.headers);
            headers.set('X-Gate-Key', config.gateKey);
            headers.set('X-Caller-Lane', 'verified' satisfies CallerLane);
            headers.set('X-Verified-Agent-Badge', agent.badge);
            headers.set('X-Verified-Agent-Number', agent.tokenId.toString());
            headers.set('X-Verified-Agent-Owner', agent.ownerAccount);
            headers.set('X-Verified-Agent-Key', `${agent.chain}:${agent.address}`);
            // Set here only, after the proof held: the caller's own headers never reach the API on this path.
            if (agent.requestDigest !== undefined) headers.set('X-Verified-Request-Digest', agent.requestDigest);
            if (agent.ownerFacts !== undefined) {
                headers.set('X-Verified-Owner-Facts', agent.ownerFacts.proves.join(','));
                headers.set('X-Verified-Owner-Proved-On', agent.ownerFacts.provedOn);
                headers.set('X-Verified-Owner-Proof', agent.ownerFacts.record);
            }
            return forward(c, asPassed(headers), call.upstreamPath);
        };

        let price: CallPrice | null = null;
        if (call.priced && charging !== null) {
            try {
                price = await charging.prices.of(userId);
            } catch {
                // Without the price nobody can say whether this call is free. It is not passed on.
                return (await write()) ?? refuse(502, 'persona_unreachable');
            }
        }
        if (price === null || charging === null) return (await write()) ?? deliver();
        if (!call.payable) {
            // This door has no way to carry a payment. The call is refused in words, and the record says it was not
            // paid, as for a caller that is shown the price and does not pay.
            const a2a = new URL(`/api/persona/${userId}/a2a/v1`, call.checked.url).toString();
            return (
                (await write({ allowed: false, error: 'payment_required' })) ??
                Response.json(
                    { error: 'payment_required', detail: `This Playdeck asks a price for each call, paid on Concordium. This door cannot take a payment: call its A2A address ${a2a} with an x402 client to pay.` },
                    { status: 402, headers: { 'Cache-Control': 'no-store' } }
                )
            );
        }

        // The caller is who it says it is, and this persona has a price. The payment middleware answers 402 with
        // the price, or checks the payment that came with the request, runs the call and settles the payment.
        let reached = false;
        const held: { refusal: ArrayBuffer | null } = { refusal: null };
        const answer = await charging.paywalls.for(price)(c, async () => {
            reached = true;
            const unwritten = await write();
            if (unwritten !== null) {
                c.res = unwritten;
                return;
            }
            const delivered = await deliver();
            held.refusal = await refusalIn(delivered);
            // A call the Playdeck refused is not paid for. The middleware settles an answer below 400 and cancels
            // the rest, so the refusal passes through it as a 409 and is handed back below as the API sent it.
            c.res = held.refusal === null ? delivered : new Response(held.refusal, { status: 409, headers: delivered.headers });
        });
        if (!reached) return (await write({ allowed: false, error: 'payment_required' })) ?? answer ?? c.res;
        if (held.refusal !== null) {
            // Hono serves `c.res` once it was set, so the refusal goes back there too.
            c.res = new Response(held.refusal, { status: 200, headers: c.res.headers });
            return c.res;
        }

        const settled = settlementOf(c.res);
        const paidWith = paidIn(c.req.raw, price);
        if (settled !== null && paidWith !== null) await reportPayment(userId, agent.badge, paidWith, settled.transaction);
        return answer ?? c.res;
    };

    /** Agent Cards are public: anyone checking a badge has to be able to read the card. */
    async function open(c: Context): Promise<Response> {
        if (!USER_ID.test(c.req.param('userId') ?? '')) return refuse(404, 'not_found');
        const answer = await forward(c, { method: 'GET', headers: pick(c.req.raw.headers, ['accept']) });
        // Only public documents come through here (the card, its keys, the registration file), so any web page may
        // read them: the Verify page checks the card's signature in the visitor's own browser, not on our server.
        const shared = new Response(answer.body, answer);
        shared.headers.set('Access-Control-Allow-Origin', '*');
        return shared;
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
                // Lines from before there were lanes name no level: a badge on them means the badge door.
                level: receipt.level ?? (receipt.badge === null ? null : 'verified'),
                peer: receipt.peer ?? null,
                person: receipt.person ?? null,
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
        const cover = await coverOf(lines, anchors, index, chain);
        if (!cover.anchored) return c.json({ found: true, anchored: false });
        // The transaction holds the record's head when the anchor was made, not this receipt's hash: the receipt is
        // covered through the hash chain. The head and its count are passed on so the page can show what is on chain.
        return c.json({
            found: true,
            anchored: true,
            inRecord: cover.inRecord,
            onChain: cover.onChain,
            transaction: cover.anchor.transaction,
            head: cover.anchor.head,
            count: cover.anchor.count,
        });
    }

    const publicChecks = new OwnerLimiter({ requests: config.receipts?.publicChecksPerMinute ?? PUBLIC_CHECKS_PER_MINUTE, perSeconds: 60 });

    /** A public answer: readable from any web page, and never kept by a cache, since "not yet" turns into "yes". */
    function shared(body: object, status: 200 | 400 | 404 | 429 | 503 = 200, headers: Record<string, string> = {}): Response {
        return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', ...headers } });
    }

    /**
     * Whether an anchor on Concordium covers one receipt, for anyone who holds its hash: the hash of a decision of
     * the gate, of a witness line, or of one of an owner's own receipts the API had witnessed. It answers with the
     * anchoring transaction and when the anchor was made, and checks the record and the chain as the API's check
     * does. It writes nothing and asks for no key. It names no owner, user id, path or request: the hash is the
     * only thing that ties the answer to anyone, and only someone who was given the receipt has it. Without a chain
     * to read anchors back from it is not offered, so a "yes" here was always checked against Concordium.
     */
    async function anchoredPublicly(c: Context): Promise<Response> {
        const chain = config.receipts?.chain;
        if (config.receipts === undefined || chain === undefined) return shared({ error: 'not_found' }, 404);
        // Hashes are written in lower case; a hash copied in upper case is the same hash.
        const hash = (c.req.param('hash') ?? '').toLowerCase();
        if (!SHA256_HEX.test(hash)) return shared({ error: 'bad_receipt_hash' }, 400);
        const wait = publicChecks.take(callerAddress(c.req.raw), (config.gate.now ?? Date.now)());
        if (wait > 0) return shared({ error: 'rate_limited' }, 429, { 'Retry-After': String(wait) });

        let lines: ChainedLine[];
        let anchors: Anchor[];
        try {
            [lines, anchors] = await Promise.all([readReceipts(config.receipts.file), readAnchors(config.receipts.anchorsFile)]);
        } catch (cause) {
            console.error('a public anchor check could not read the record:', cause instanceof Error ? cause.message : cause);
            return shared({ error: 'record_unavailable' }, 503);
        }
        const index = lines.findIndex((line) => line.hash === hash || (isWitness(line) && line.digest === hash));
        if (index === -1) return shared({ found: false });
        let cover: Cover;
        try {
            cover = await coverOf(lines, anchors, index, chain);
        } catch (cause) {
            // The node could not be asked. Nothing is said to be on chain on a guess.
            console.error('a public anchor check could not reach the chain:', cause instanceof Error ? cause.message : cause);
            return shared({ error: 'chain_unavailable' }, 503);
        }
        if (!cover.anchored) return shared({ found: true, anchored: false });
        return shared({ found: true, anchored: true, inRecord: cover.inRecord, onChain: cover.onChain, transaction: cover.anchor.transaction, at: cover.anchor.at });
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

    async function sponsorCall(c: Context): Promise<Response> {
        const sponsor = config.sponsor;
        if (sponsor === undefined) return refuse(404, 'not_found');
        if (!fromApi(c)) return refuse(401, 'gate_key_required');
        const call = parseSponsorCall(await c.req.json().catch(() => null));
        if (typeof call === 'string') return c.json({ sponsored: false, reason: call }, 400);
        const answer = await sponsor.sponsor(call);
        if (!answer.ok) return c.json({ sponsored: false, reason: answer.reason }, answer.status);
        return c.json({ sponsored: true, sponsor: answer.sponsor, transaction: answer.transaction, expiry: answer.expiry }, 200, { 'Cache-Control': 'no-store' });
    }

    async function ownerProof(c: Context, step: 'start' | 'finish'): Promise<Response> {
        if (config.ownerProofs === undefined) return refuse(404, 'not_found');
        if (!fromApi(c)) return refuse(401, 'gate_key_required');
        const answer = await config.ownerProofs[step](await c.req.json().catch(() => null));
        return c.json(answer.body, answer.status, { 'Cache-Control': 'no-store' });
    }

    /** One escrow deal, read on chain. Only the API may ask. */
    async function escrowDeal(c: Context): Promise<Response> {
        const escrow = config.escrow;
        if (escrow === undefined) return refuse(404, 'not_found');
        if (!fromApi(c)) return refuse(401, 'gate_key_required');
        const id = c.req.param('id') ?? '';
        if (!DEAL_ID.test(id) || BigInt(id) > U64_MAX) return refuse(404, 'not_found');
        try {
            const said = await escrow.node.view(escrow.contract, BigInt(id));
            if (!said.found) return refuse(404, 'not_found');
            return c.json(decodeDealView(said.hex), 200, { 'Cache-Control': 'no-store' });
        } catch (cause) {
            // The node could not be asked, or answered bytes that are no deal. Nothing is said on a guess.
            console.error(`escrow deal ${id} could not be read:`, cause instanceof Error ? cause.message : cause);
            return refuse(503, 'chain_unavailable');
        }
    }

    /** What one transaction did to the escrow: pending, failed, or final with the escrow's own events. Only the API may ask. */
    async function escrowTransaction(c: Context): Promise<Response> {
        const escrow = config.escrow;
        if (escrow === undefined) return refuse(404, 'not_found');
        if (!fromApi(c)) return refuse(401, 'gate_key_required');
        const hash = (c.req.param('hash') ?? '').toLowerCase();
        if (!SHA256_HEX.test(hash)) return refuse(404, 'not_found');
        try {
            const said = await escrow.node.transaction(hash);
            if (said === null) return refuse(404, 'not_found');
            return c.json(escrowTransactionAnswer(said, escrow.contract), 200, { 'Cache-Control': 'no-store' });
        } catch (cause) {
            console.error(`escrow transaction ${hash} could not be read:`, cause instanceof Error ? cause.message : cause);
            return refuse(503, 'chain_unavailable');
        }
    }

    // A fault in a handler answers as JSON the gateway wrote, never as a bare text page. The platform in front of the
    // gateway (infra/cloudflare/gate) answers 500 in plain text when the gateway itself cannot be reached, and the two
    // must be told apart from the outside: that is how the 500 of 8 Dec was traced.
    app.onError((cause, c) => {
        console.error(`${c.req.method} ${new URL(c.req.url).pathname} failed:`, cause);
        return refuse(500, 'gateway_error');
    });

    app.get('/health', (c) => c.json({ status: 'ok' }));
    app.get('/internal/escrow/deals/:id', escrowDeal);
    app.get('/internal/escrow/tx/:hash', escrowTransaction);
    app.post('/internal/sponsor', sponsorCall);
    app.post('/internal/owner-proof/start', (c) => ownerProof(c, 'start'));
    app.post('/internal/owner-proof/finish', (c) => ownerProof(c, 'finish'));
    app.get('/internal/calls/:userId', callsTo);
    app.post('/internal/witness', witness);
    app.get('/internal/check/:userId/:hash', check);
    app.get('/receipts/:hash/anchor', anchoredPublicly);
    app.post('/internal/wallet-signature', walletSignature);
    app.post('/api/persona/:userId/a2a/v1', gated(TO_API, true, true));
    // A push brings back work the persona itself asked for. Nobody is charged for delivering it.
    app.post('/api/persona/push/:userId', gated(TO_API_FOR_PUSH));
    app.get('/api/persona/:userId/.well-known/agent-card.json', open);
    // The key the card's A2A v1.0 signature names, and the persona's ERC-8004 registration file. Public, like the card.
    app.get('/api/persona/:userId/.well-known/jwks.json', open);
    app.get('/api/persona/:userId/.well-known/agent-registration.json', open);
    app.get('/api/concordium/:userId/agent-card.json', open);
    app.get('/api/concordium/:userId/.well-known/concordium-proof.json', open);
    app.get('/api/concordium/:userId/owner-facts', open);
    // A gate URL puts this same door in front of an address an owner chose, with no code on their side (gateurl.ts).
    mountGateUrls(app, {
        upstream: config.upstream,
        gateKey: config.gateKey,
        gate: config.gate,
        asCalled: (c) => addressCalled(new URL(c.req.url), c.req.header('x-forwarded-host')),
        callerOf: callerAddress,
        ...(config.receipts === undefined ? {} : { receiptsFile: config.receipts.file }),
        ...(config.fetch === undefined ? {} : { fetch: config.fetch }),
    });
    // Any MCP client asks a persona through this same door, with one address and nothing to install (mcpdoor.ts).
    mountMcpDoor(app, {
        pass: passCall,
        asCalled: (c) => addressCalled(new URL(c.req.url), c.req.header('x-forwarded-host')),
        allowedOrigins: publicOrigins.map((origin) => origin.origin),
    });
    // Playdeck Market's digital items, bought over x402 (market.ts). Only with payments set: without a facilitator
    // nothing can be sold.
    if (config.payments !== undefined) {
        mountMarketDoor(app, {
            upstream: config.upstream,
            gateKey: config.gateKey,
            facilitator: config.payments.facilitator,
            gateFor: marketGate,
            decide: decideHeld,
            asCalled: (c) => addressCalled(new URL(c.req.url), c.req.header('x-forwarded-host')),
            callerOf: callerAddress,
            ...(config.open?.publicPerMinute === undefined ? {} : { anonymousPerMinute: config.open.publicPerMinute }),
            ...(config.gate.now === undefined ? {} : { now: config.gate.now }),
            ...(config.fetch === undefined ? {} : { fetch: config.fetch }),
        });
    }
    // Everything else on the API belongs to the owner's own app and is not reachable from here.
    app.all('*', () => refuse(404, 'not_found'));

    return app;
}
