import { createHash, timingSafeEqual } from 'node:crypto';

import { MemoryNonceStore } from '@linkgate/core';
import { guard, type Admitted, type GateOptions } from '@linkgate/gate/web';
import type { Context, Hono } from 'hono';

import { readReceipts } from './anchor';
import { isWitness } from './receipts';
import { sendToTarget, TargetError, type TargetLimits } from './target';

// A gate URL: the same door that fronts a persona, put in front of an address an owner chose, with no code on their
// side. https://gate.playdeck.co/g/<slug>/... checks the caller exactly as a persona's door does (the same `guard`,
// the same record), then sends the request on to the owner's address with a secret only the gate knows, so the
// owner's agent can turn away anything that did not come through the gate.

/**
 * How an agent gets a verified owner, in words. Every refusal and every gated card says it; the address of a page
 * that explains it (the gate's `docsUrl`) is added only when the gateway is given one, so a caller is never sent to a
 * page that is not there.
 */
export const VERIFIED_OWNER_STEP =
    'An agent gets a verified owner when its owner, verified on Concordium, links the agent’s key in Concordium’s Agent Registry once; the agent then signs each request with that key and sends its badge.';
/** The header the target checks. Its value is the gate's secret, shown to the owner once when the gate was made. */
export const GATE_SECRET_HEADER = 'Playdeck-Gate-Secret';
/** Headers the gate sets on what it sends on, so the target knows who was let through. Callers cannot set them. */
const GATE_HEADER_PREFIX = 'playdeck-gate-';

// Lower-case letters and digits, as the API makes them (services/api/agent/gates.py new_slug).
const SLUG = /^[a-z0-9]{8,32}$/;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_CARD_BYTES = 256 * 1024;
// A gate that was switched off or changed is seen this long after, at most. Short, because a switch-off has to hold.
const LOOKUP_SECONDS = 15;
const LOOKUPS_KEPT = 1000;
const DECISIONS_SHOWN = 20;

export type GateKind = 'a2a' | 'mcp' | 'web';
export type GateAccess = 'verified' | 'public';

/** One gate, as the API describes it to the gateway. */
export interface GateRecord {
    id: string;
    slug: string;
    name: string;
    kind: GateKind;
    /** Where requests are sent on to. For an A2A agent, the JSON-RPC endpoint its card names. */
    target: URL;
    /** The A2A agent's own card, which the gate serves rewritten. */
    card: URL | null;
    access: GateAccess;
    publicPerMinute: number;
    secret: string;
}

export interface GateUrlOptions {
    upstream: string;
    gateKey: string;
    /** The gateway's own gate options. Each gate's door is built from them, without the persona door rule. */
    gate: GateOptions;
    /** The address the caller signed, as the gateway works it out from the request. */
    asCalled: (c: Context) => URL;
    /** What a public caller is counted by. */
    callerOf: (request: Request) => string;
    receiptsFile?: string;
    /** How the API is asked. Tests pass their own. */
    fetch?: typeof fetch;
    /** Tests only: how targets are reached. */
    target?: TargetLimits;
}

function refuse(status: number, error: string, message: string): Response {
    return Response.json({ error, message }, { status, headers: { 'Cache-Control': 'no-store' } });
}

// What one turned-away caller is told, in a sentence, beside the gate's own reasons.
const TEACH: Record<string, string> = {
    agent_proof_required: 'This agent only answers agents with a verified owner on Concordium: sign the request with your agent key and send its badge.',
    badge_header_missing: 'The request is signed but carries no Agent-Badge header: send your agent’s badge with every request.',
    badge_header_invalid: 'The Agent-Badge header is not a badge: send the badge your agent got when its owner linked it on Concordium.',
    unknown_badge: 'That badge is not in the Concordium agent registry: your agent’s owner links it first.',
    untrusted_registry: 'That badge is from a registry this gate does not trust: link your agent in the Concordium agent registry.',
    bad_signature: 'The signature did not hold: sign each request with the key linked to your badge.',
    expired: 'The signature is too old: sign each request when you send it.',
    replay: 'That signed request was already used: sign each request afresh.',
    key_mismatch: 'The request was signed with a key that is not the one linked to this badge.',
    revoked: 'This agent was switched off by its owner on Concordium, so no gate lets it through.',
    owner_denied: 'The owner of this gate does not let in agents of this owner.',
    rate_limited: 'Too many calls in a short time: wait, then try again.',
};
const TEACH_DEFAULT = 'This gate lets through only agents with a verified owner on Concordium.';

/** The gate's refusal with one plain sentence about what is missing, the step that gets it, and where to read more if a page is named. */
async function teaching(refusal: Response, helpUrl: string | undefined): Promise<Response> {
    const said: unknown = await refusal.json().catch((cause: unknown) => {
        // The gate always answers JSON; a refusal that is not is still a refusal, so it is told in the gate's words.
        console.error(`a gate refusal was not JSON: ${cause instanceof Error ? cause.message : 'unknown error'}`);
        return {};
    });
    const body = typeof said === 'object' && said !== null ? (said as Record<string, unknown>) : {};
    const error = typeof body.error === 'string' ? body.error : '';
    const told = { ...body, message: TEACH[error] ?? TEACH_DEFAULT, step: VERIFIED_OWNER_STEP, ...(helpUrl === undefined ? {} : { help: helpUrl }) };
    return new Response(JSON.stringify(told), {
        status: refusal.status,
        headers: refusal.headers,
    });
}

// Hop-by-hop headers (RFC 9110 section 7.6.1) and those that only make sense on the connection to the gate.
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length', 'expect', 'http2-settings']);
// What the caller proved itself with, or paid with, is for the gate, not for whoever is behind it: a signature or a
// token sent on could be replayed elsewhere. What the forwarder in front of the gate added about the caller stays here
// too, and so does anything claiming to be from the gate.
const KEPT_BACK = new Set([
    'authorization',
    'cookie',
    'signature',
    'signature-input',
    'content-digest',
    'agent-badge',
    'concordium-buyer-proof',
    'payment-signature',
    'x-payment',
    'x-gate-key',
    'forwarded',
    'x-real-ip',
    'true-client-ip',
    'cdn-loop',
    'x-caller-lane',
    'accept-encoding',
]);
const KEPT_BACK_PREFIXES = ['x-forwarded-', 'cf-', 'x-verified-', GATE_HEADER_PREFIX];
// What comes back from the target. A list of what may pass, so cookies for the gate's domain, a Location, and the
// target's own transport headers never reach the caller as if they were the gate's.
const TO_CALLER = ['content-type', 'content-encoding', 'content-language', 'cache-control', 'etag', 'last-modified', 'vary', 'retry-after', 'mcp-session-id', 'mcp-protocol-version', 'a2a-version', 'a2a-extensions'];

/** The caller's headers that go on to the target. */
export function headersToTarget(from: Headers): Headers {
    const named = new Set((from.get('connection') ?? '').split(',').map((name) => name.trim().toLowerCase()));
    const out = new Headers();
    for (const [name, value] of from) {
        if (HOP_BY_HOP.has(name) || KEPT_BACK.has(name) || named.has(name) || KEPT_BACK_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
        out.append(name, value);
    }
    // Sent as it comes, so the size cap counts what the caller receives.
    out.set('accept-encoding', 'identity');
    return out;
}

export function headersToCaller(from: Headers): Headers {
    const out = new Headers();
    for (const name of TO_CALLER) {
        const value = from.get(name);
        if (value !== null) out.set(name, value);
    }
    return out;
}

/**
 * The target address for the part of the path after /g/<slug>. A dot segment, written plainly or percent-encoded,
 * is refused: it would climb out of the path the owner chose.
 */
export function targetFor(base: URL, rest: string, search: string): URL | null {
    const segments = rest.split('/').filter((segment) => segment !== '');
    if (segments.some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment))) return null;
    const url = new URL(base.href);
    const root = url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname;
    url.pathname = segments.length === 0 ? base.pathname : `${root}/${segments.join('/')}${rest.endsWith('/') ? '/' : ''}`;
    url.search = search;
    return url;
}

/** Reads a request body, refusing one larger than the cap without reading past it. Null when it is too large. */
async function readCapped(request: Request, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
    if (Number(request.headers.get('content-length') ?? 0) > max) return null;
    if (request.body === null) return new Uint8Array();
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = request.body.getReader();
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > max) {
            await reader.cancel();
            return null;
        }
        chunks.push(value);
    }
    const body = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
        body.set(chunk, at);
        at += chunk.byteLength;
    }
    return body;
}

function targetRefusal(cause: unknown): Response {
    if (!(cause instanceof TargetError)) throw cause;
    switch (cause.code) {
        case 'timeout':
            return refuse(504, 'target_timeout', cause.message);
        case 'redirected':
            return refuse(502, 'target_redirected', cause.message);
        case 'not_https':
        case 'bad_address':
        case 'blocked_address':
            return refuse(502, 'target_blocked', 'The address behind this gate is not one a gate sends requests to.');
        default:
            return refuse(502, 'target_unreachable', 'The agent behind this gate could not be reached.');
    }
}

function parseRecord(said: unknown): GateRecord | null {
    if (typeof said !== 'object' || said === null) return null;
    const field = (name: string): unknown => (said as Record<string, unknown>)[name];
    const [id, slug, name, kind, target, card, access, perMinute, secret] = ['id', 'slug', 'name', 'kind', 'target_url', 'card_url', 'access', 'public_per_minute', 'secret'].map(field);
    if (typeof id !== 'string' || typeof slug !== 'string' || typeof name !== 'string' || typeof target !== 'string' || typeof secret !== 'string' || secret === '') return null;
    if (kind !== 'a2a' && kind !== 'mcp' && kind !== 'web') return null;
    if (access !== 'verified' && access !== 'public') return null;
    if (typeof perMinute !== 'number' || !Number.isInteger(perMinute) || perMinute < 1) return null;
    if (card !== null && card !== undefined && typeof card !== 'string') return null;
    return { id, slug, name, kind, target: new URL(target), card: typeof card === 'string' ? new URL(card) : null, access, publicPerMinute: perMinute, secret };
}

/** The gate's door rule in words, for the card. */
function doorWords(gate: GateRecord): string {
    return gate.access === 'verified'
        ? 'Only agents with a verified owner on Concordium are let through: sign each request with your agent key and send its badge.'
        : `Anyone may call, up to ${gate.publicPerMinute} calls a minute for each caller. A signed request with a badge is checked against Concordium.`;
}

/**
 * The target's agent card with its address rewritten to the gate, so an A2A client that reads it calls through
 * the gate. Interfaces at any other address are left out: they would be a way round the door. The card's
 * signatures are left out too, as they no longer hold for what was changed.
 */
export function gatedCard(card: Record<string, unknown>, gate: GateRecord, gateUrl: string, helpUrl?: string): Record<string, unknown> {
    const sameTarget = (url: unknown): boolean => typeof url === 'string' && url === gate.target.href;
    const rewritten: Record<string, unknown> = { ...card };
    delete rewritten.signatures;
    // A v0.3 card names its endpoint in `url`. Another endpoint there is one the gate does not send to.
    if (sameTarget(card.url)) rewritten.url = gateUrl;
    else delete rewritten.url;
    for (const field of ['supportedInterfaces', 'additionalInterfaces']) {
        const listed = card[field];
        if (!Array.isArray(listed)) continue;
        rewritten[field] = listed
            .filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null && sameTarget((entry as Record<string, unknown>).url))
            .map((entry) => ({ ...entry, url: gateUrl }));
    }
    const description = typeof card.description === 'string' ? card.description : '';
    const howTo = helpUrl === undefined ? VERIFIED_OWNER_STEP : `${VERIFIED_OWNER_STEP} More: ${helpUrl}`;
    rewritten.description = `This agent is behind a Playdeck gate. ${doorWords(gate)} ${howTo}${description === '' ? '' : `\n\n${description}`}`;
    rewritten['x-playdeck-gate'] = {
        access: gate.access,
        step: VERIFIED_OWNER_STEP,
        ...(helpUrl === undefined ? {} : { help: helpUrl }),
        ...(gate.access === 'public' ? { publicPerMinute: gate.publicPerMinute } : {}),
    };
    return rewritten;
}

/** Adds the gate URL routes to a gateway. Mounted before the gateway's catch-all. */
export function mountGateUrls(app: Hono, options: GateUrlOptions): void {
    const send = options.fetch ?? fetch;
    const lookups = new Map<string, { gate: GateRecord | null; until: number }>();
    const doors = new Map<string, { key: string; door: GateOptions }>();
    // One store for every gate: a signed request is spent once, whichever gate it was sent to.
    const nonceStore = new MemoryNonceStore();
    const now = options.gate.now ?? Date.now;

    /** The gate with this slug, switched on, or null. Throws when the API cannot say. */
    async function gateOf(slug: string): Promise<GateRecord | null> {
        const kept = lookups.get(slug);
        if (kept !== undefined && kept.until > Date.now()) return kept.gate;
        const answer = await send(new URL(`/api/gates/internal/${slug}`, options.upstream), {
            method: 'GET',
            headers: { Accept: 'application/json', 'X-Gate-Key': options.gateKey },
        });
        let gate: GateRecord | null = null;
        if (answer.status !== 404) {
            if (!answer.ok) throw new Error(`the API answered ${answer.status} when asked for a gate`);
            gate = parseRecord(await answer.json());
            if (gate === null) throw new Error('the API answered something that is not a gate');
        }
        if (lookups.size >= LOOKUPS_KEPT) lookups.delete(lookups.keys().next().value ?? '');
        lookups.set(slug, { gate, until: Date.now() + LOOKUP_SECONDS * 1000 });
        return gate;
    }

    /**
     * The gate's door. Built once per gate and setting and then kept, because the gate keeps its rate counts per
     * options object. A persona's door rule is left out: it is read from the persona API by path, and a gate has none.
     */
    function doorOf(gate: GateRecord): GateOptions {
        const key = `${gate.access}:${gate.publicPerMinute}`;
        const kept = doors.get(gate.id);
        if (kept !== undefined && kept.key === key) return kept.door;
        const base = options.gate;
        const door: GateOptions = {
            network: base.network,
            nonceStore,
            ...(base.docsUrl === undefined ? {} : { docsUrl: base.docsUrl }),
            ...(base.reader === undefined ? {} : { reader: base.reader }),
            ...(base.now === undefined ? {} : { now: base.now }),
            ...(base.trustedRegistries === undefined ? {} : { trustedRegistries: base.trustedRegistries }),
            ...(base.trustedVerifiers === undefined ? {} : { trustedVerifiers: base.trustedVerifiers }),
            ...(base.limitPerOwner === undefined ? {} : { limitPerOwner: base.limitPerOwner }),
            ...(base.linkUrl === undefined ? {} : { linkUrl: base.linkUrl }),
            ...(base.receipts === undefined ? {} : { receipts: base.receipts }),
            ...(gate.access === 'public'
                ? { lanes: { public: { limitPerCaller: { requests: gate.publicPerMinute, perSeconds: 60 }, callerOf: options.callerOf } } }
                : {}),
        };
        doors.set(gate.id, { key, door });
        return door;
    }

    async function lookUp(c: Context): Promise<GateRecord | Response> {
        const slug = c.req.param('slug') ?? '';
        if (!SLUG.test(slug)) return refuse(404, 'not_found', 'There is no gate at this address.');
        try {
            return (await gateOf(slug)) ?? refuse(404, 'not_found', 'There is no gate at this address, or its owner switched it off.');
        } catch (cause) {
            console.error(`gate ${slug} could not be looked up: ${cause instanceof Error ? cause.message : 'unknown error'}`);
            return refuse(503, 'gate_unavailable', 'This gate cannot check callers right now. Try again shortly.');
        }
    }

    function headersFor(gate: GateRecord, from: Headers, outcome: Admitted): Headers {
        const headers = headersToTarget(from);
        headers.set(GATE_SECRET_HEADER, gate.secret);
        if ('lane' in outcome) {
            headers.set('Playdeck-Gate-Lane', outcome.lane);
        } else if (outcome.agent !== null) {
            headers.set('Playdeck-Gate-Lane', 'verified');
            headers.set('Playdeck-Gate-Agent-Badge', outcome.agent.badge);
            headers.set('Playdeck-Gate-Agent-Owner', outcome.agent.ownerAccount);
        }
        return headers;
    }

    async function pass(c: Context): Promise<Response> {
        const found = await lookUp(c);
        if (found instanceof Response) return found;
        const gate = found;

        const hasBody = c.req.method !== 'GET' && c.req.method !== 'HEAD';
        const body = hasBody ? await readCapped(c.req.raw, MAX_BODY_BYTES) : null;
        if (hasBody && body === null) return refuse(413, 'request_too_large', 'The request is larger than a gate takes.');

        const asCalled = options.asCalled(c);
        const rest = asCalled.pathname.slice(`/g/${gate.slug}`.length);
        const to = targetFor(gate.target, rest, asCalled.search);
        if (to === null) return refuse(400, 'bad_path', 'That path is not one a gate sends on.');

        const outcome = await guard(new Request(asCalled, { method: c.req.method, headers: c.req.raw.headers, ...(body === null ? {} : { body }) }), doorOf(gate));
        if (outcome instanceof Response) return outcome.status === 401 || outcome.status === 403 ? teaching(outcome, options.gate.docsUrl) : outcome;
        // A gateway set to let callers through unchecked during a registry outage would say so here. A gate URL never
        // passes a caller on as checked when it was not.
        if (!('lane' in outcome) && outcome.agent === null) return refuse(503, 'registry_unavailable', 'The Concordium registry cannot be read right now. Try again shortly.');

        let answer: Response;
        try {
            answer = await sendToTarget({ url: to, method: c.req.method, headers: headersFor(gate, c.req.raw.headers, outcome), body }, options.target);
        } catch (cause) {
            return targetRefusal(cause);
        }
        return new Response(answer.body, { status: answer.status, headers: headersToCaller(answer.headers) });
    }

    /** The target's card, rewritten to the gate. Public like every agent card: a caller reads it before it can sign. */
    async function card(c: Context): Promise<Response> {
        const found = await lookUp(c);
        if (found instanceof Response) return found;
        const gate = found;
        if (gate.kind !== 'a2a' || gate.card === null) return refuse(404, 'not_found', 'This gate is not in front of an A2A agent.');

        let answer: Response;
        try {
            const headers = new Headers({ Accept: 'application/json', 'Accept-Encoding': 'identity', [GATE_SECRET_HEADER]: gate.secret });
            answer = await sendToTarget({ url: gate.card, method: 'GET', headers, body: null }, { maxResponseBytes: MAX_CARD_BYTES, ...options.target });
            if (answer.status !== 200) return refuse(502, 'card_unavailable', `The agent behind this gate answered ${answer.status} when asked for its card.`);
            const read: unknown = await answer.json();
            if (typeof read !== 'object' || read === null || Array.isArray(read)) return refuse(502, 'card_unavailable', 'The agent behind this gate has no agent card.');
            const gateUrl = new URL(`/g/${gate.slug}`, options.asCalled(c).origin).href;
            return Response.json(gatedCard(read as Record<string, unknown>, gate, gateUrl, options.gate.docsUrl), {
                headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' },
            });
        } catch (cause) {
            if (cause instanceof TargetError) return targetRefusal(cause);
            if (cause instanceof SyntaxError || (cause instanceof TypeError && cause.cause instanceof TargetError)) {
                return refuse(502, 'card_unavailable', 'The agent behind this gate has no readable agent card.');
            }
            throw cause;
        }
    }

    function fromApi(c: Context): boolean {
        const digest = (text: string): Buffer => createHash('sha256').update(text).digest();
        return timingSafeEqual(digest(c.req.header('X-Gate-Key') ?? ''), digest(options.gateKey));
    }

    /** The newest decisions at one gate, for its owner's app. Only the API may ask, with the gate key. */
    async function decisions(c: Context): Promise<Response> {
        const slug = c.req.param('slug') ?? '';
        if (options.receiptsFile === undefined || !SLUG.test(slug)) return refuse(404, 'not_found', 'Not found.');
        if (!fromApi(c)) return refuse(401, 'gate_key_required', 'Only the API may ask.');
        const prefix = `/g/${slug}`;
        const lines = await readReceipts(options.receiptsFile);
        const shown = lines
            .flatMap((line) => (isWitness(line) || (line.path !== prefix && !line.path.startsWith(`${prefix}/`)) ? [] : [line]))
            .slice(-DECISIONS_SHOWN)
            .reverse()
            .map((line) => ({
                at: line.at,
                method: line.method,
                path: line.path.slice(prefix.length) || '/',
                allowed: line.allowed,
                error: line.error,
                level: line.level ?? (line.badge === null ? null : 'verified'),
                badge: line.badge,
                ownerAccount: line.ownerAccount,
                hash: line.hash,
            }));
        return Response.json({ decisions: shown, at: new Date(now()).toISOString() });
    }

    app.get('/internal/gates/:slug/decisions', decisions);
    app.get('/g/:slug/.well-known/agent-card.json', card);
    app.all('/g/:slug', pass);
    app.all('/g/:slug/*', pass);
}
