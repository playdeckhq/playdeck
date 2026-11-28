import { createHash, randomUUID } from 'node:crypto';

import { whyNotAllowed, whyNotReachable, type LookupAll } from './address';
import { createAgentFetch } from './fetch';
import type { AgentSigner } from './signer';

// Calling a Playdeck, or any agent that speaks A2A, for an agent that cannot: the OpenAI Agents SDK, the Vercel AI
// SDK, LlamaIndex and n8n have no A2A client of their own. One call reads the card, picks the protocol version,
// sends one message and waits for the answer.
//
// Spec: https://a2a-protocol.org/latest/specification/ (v1.0), with the v0.3 shapes many agents still speak. The
// card is read from /.well-known/agent-card.json (section 8.2) or the older /.well-known/agent.json; the endpoint
// and version come from `supportedInterfaces` (v1.0) or `url` and `protocolVersion` (v0.3). JSON-RPC only.
//
// A Playdeck sorts its callers into three lanes, and this client presents the strongest credential it holds:
//   verified  the request is signed with the agent's key and carries its badge. The gate checks on Concordium
//             that the key is bound to an identity-verified owner and that the agent is active.
//   peer      a bearer token the Playdeck's owner issued to this agent. Playdeck asserts who holds it.
//   public    nothing. The Playdeck answers only from what its owner shares on the public card.
// The lane in the answer is the Playdeck's own word for how it served the call, read from its receipt.

/** The receipt extension a Playdeck writes into every answer: the lane it served, and its receipt's hash. */
export const RECEIPT_EXTENSION = 'https://www.playdeck.co/a2a/extensions/receipt/v1';
const CARD_PATHS = ['/.well-known/agent-card.json', '/.well-known/agent.json'] as const;
/** A card is a few kilobytes. A quarter of a megabyte is room for a large skill list, not for a trap. */
const MAX_CARD_BYTES = 262_144;
/** An answer is text and a little JSON. */
const MAX_REPLY_BYTES = 1_048_576;
/** What of an answer's text is handed back: enough for any real reply. */
const MAX_REPLY_TEXT = 16_000;
const CARD_TIMEOUT_MS = 10_000;
/** Redirects followed while reading one card address. More than this is a loop or a trap, not a moved card. */
const MAX_CARD_REDIRECTS = 3;
// Agents that answer synchronously take seconds; one that thinks with tools can take most of a minute.
const SEND_TIMEOUT_MS = 60_000;
/** x402 prices in CCD are written in micro CCD: CCD has six decimals. */
const MICRO_CCD_PER_CCD = 1_000_000n;

// Matches "Major.Minor" with an optional patch, as A2A versions are written (section 3.6).
const VERSION = /^\s*(\d+)\.(\d+)(?:\.\d+)?\s*$/;
// Matches a SHA-256 in hex: exactly 64 characters, each 0 to 9 or a to f.
const SHA256_HEX = /^[0-9a-f]{64}$/;
// Matches an address that names its scheme, such as "https://".
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
// Matches a whole amount in an asset's smallest unit: digits only, as x402 writes amounts.
const WHOLE_AMOUNT = /^[0-9]{1,30}$/;

export type Lane = 'verified' | 'peer' | 'public';
export type A2AVersion = '1.0' | '0.3';

export type CallErrorCode =
    | 'not_allowed'
    | 'no_card'
    | 'no_endpoint'
    | 'unreachable'
    | 'proof_required'
    | 'unauthorized'
    | 'token_refused'
    | 'revoked'
    | 'payment_required'
    | 'rate_limited'
    | 'remote_error'
    | 'refused'
    | 'bad_reply';

/** What a seller asked for in its 402, as x402 writes it. Nothing is paid by this client. */
export interface PriceAsked {
    amount: string;
    asset: string;
    network: string | null;
    payTo: string | null;
    /** The amount in words, for example "0.25 CCD". */
    said: string;
}

export class CallError extends Error {
    readonly code: CallErrorCode;
    /** Set for `payment_required` when the answer named a price. */
    readonly price: PriceAsked | null;

    constructor(code: CallErrorCode, message: string, options?: ErrorOptions & { price?: PriceAsked }) {
        super(message, options);
        this.name = 'CallError';
        this.code = code;
        this.price = options?.price ?? null;
    }
}

export interface AgentCardInfo {
    /** Where the card was read. */
    cardUrl: string;
    name: string;
    endpoint: string;
    version: A2AVersion;
    /** SHA-256 of the card's bytes as read, so a record can name the card it relied on. */
    sha256: string;
}

export interface ReceiptReference {
    hash: string;
    prevHash: string | null;
    verifyUrl: string | null;
}

export interface AgentReply {
    agent: AgentCardInfo;
    /** The credential this agent presented. */
    sentOn: Lane;
    /** The lane the other side says it served, from its receipt. Null when the answer carries no receipt. */
    servedOn: Lane | null;
    /** `completed`, `input-required`, `failed` and so on, as A2A names task states. */
    state: string;
    text: string;
    taskId: string | null;
    contextId: string | null;
    receipt: ReceiptReference | null;
}

export interface CallOptions {
    /** The agent's key and its badge on Concordium. With both, every request is signed. */
    signer?: AgentSigner;
    badge?: string;
    /**
     * The bearer token an owner issued to this agent for the endpoint's host, if any. A token is only ever sent to
     * the host it was issued for: a card could name an endpoint somewhere else.
     */
    peerTokenFor?: (endpoint: URL) => string | undefined;
    /** Hosts this agent may call. Empty means any host over https, except an address inside a private network. */
    allowedHosts?: string[];
    fetch?: typeof fetch;
    /** How a host's name is looked up before each request. node:dns unless set; null skips the lookup. */
    lookup?: LookupAll | null;
}

const reasonOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

const withScheme = (given: string): string => {
    const text = given.trim();
    return HAS_SCHEME.test(text) ? text : `https://${text}`;
};

/** The host an address names, read the way `cardAddresses` reads it. */
export function hostOf(given: string): string {
    try {
        return new URL(withScheme(given)).hostname;
    } catch (cause) {
        throw new CallError('not_allowed', 'That is not an address.', { cause });
    }
}

/**
 * Where to look for a card, from what was given: a card's own address, or a site or agent address under which
 * the well-known paths are tried in order.
 */
export function cardAddresses(given: string, allowedHosts: string[] = []): string[] {
    const address = withScheme(given);
    const why = whyNotAllowed(address, allowedHosts);
    if (why !== null) throw new CallError('not_allowed', why);
    const url = new URL(address);
    url.hash = '';
    if (url.pathname.endsWith('.json')) return [url.toString()];
    // The path without its trailing slashes.
    const base = url.pathname.replace(/\/+$/, '');
    // An A2A endpoint may answer a GET with its own card, at any path, so a path that was given is read first.
    const fromPath = base === '' ? [] : [url.toString(), ...CARD_PATHS.map((path) => `${url.origin}${base}${path}`)];
    return [...new Set([...fromPath, ...CARD_PATHS.map((path) => `${url.origin}${path}`)])];
}

function versionOf(value: unknown): A2AVersion | null {
    const match = typeof value === 'string' ? VERSION.exec(value) : null;
    if (match === null) return null;
    const version = `${Number(match[1])}.${Number(match[2])}`;
    return version === '1.0' || version === '0.3' ? version : null;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The JSON-RPC endpoint and the version to speak there: v1.0 where offered, else v0.3. */
function endpointOf(card: Record<string, unknown>, allowedHosts: string[]): { endpoint: string; version: A2AVersion } {
    const offered = new Map<A2AVersion, string>();
    const interfaces = Array.isArray(card['supportedInterfaces']) ? card['supportedInterfaces'] : [];
    for (const entry of interfaces) {
        if (!isRecord(entry) || String(entry['protocolBinding'] ?? '').toUpperCase() !== 'JSONRPC') continue;
        const version = versionOf(entry['protocolVersion']);
        if (version !== null && typeof entry['url'] === 'string' && !offered.has(version)) offered.set(version, entry['url']);
    }
    const transport = String(card['preferredTransport'] ?? 'JSONRPC').toUpperCase();
    if (typeof card['url'] === 'string' && transport === 'JSONRPC' && !offered.has('0.3')) offered.set('0.3', card['url']);
    for (const version of ['1.0', '0.3'] as const) {
        const endpoint = offered.get(version);
        if (endpoint === undefined) continue;
        const why = whyNotAllowed(endpoint, allowedHosts);
        if (why !== null) throw new CallError('not_allowed', `The card names its endpoint at ${endpoint}. ${why}`);
        return { endpoint, version };
    }
    throw new CallError('no_endpoint', 'The card names no JSON-RPC endpoint this client can speak to.');
}

async function readCapped(response: Response, maxBytes: number, tooLarge: () => CallError): Promise<Uint8Array> {
    const reader = response.body?.getReader();
    if (reader === undefined) return new Uint8Array();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > maxBytes) {
            await reader.cancel();
            throw tooLarge();
        }
        chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }
    return bytes;
}

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function parseJson(bytes: Uint8Array): unknown {
    try {
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
    } catch (cause) {
        if (cause instanceof SyntaxError || cause instanceof TypeError) return undefined;
        throw cause;
    }
}

/**
 * GETs one card address, following redirects by hand. A redirect is followed for reading a card, which carries no
 * credential, but each hop is checked before it is requested: the request itself can reach a host nobody allowed,
 * one inside the developer's own network among them, even when its answer would be thrown away.
 */
async function getCard(address: string, send: typeof fetch, allowedHosts: string[], lookup: LookupAll | null | undefined): Promise<Response> {
    let current = address;
    for (let followed = 0; ; followed += 1) {
        // The first address passed whyNotAllowed in cardAddresses; what its name resolves to is checked here, per hop.
        const unreachable = await whyNotReachable(current, allowedHosts, lookup);
        if (unreachable !== null) throw new CallError('not_allowed', current === address ? unreachable : `${address} sends callers on to ${current}. ${unreachable}`);
        const response = await send(current, { headers: { Accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(CARD_TIMEOUT_MS) });
        if (response.status < 300 || response.status >= 400) return response;
        await response.body?.cancel();
        const location = response.headers.get('Location');
        if (location === null) throw new CallError('no_card', `${current} redirects without saying where to.`);
        if (followed === MAX_CARD_REDIRECTS) throw new CallError('not_allowed', 'The card address redirects too many times.');
        let next: string;
        try {
            next = new URL(location, current).toString();
        } catch (cause) {
            throw new CallError('no_card', `${current} redirects to something that is not an address.`, { cause });
        }
        current = next;
    }
}

/** Reads and parses the agent card behind an address. Throws CallError. */
export async function fetchCard(given: string, options: Pick<CallOptions, 'allowedHosts' | 'fetch' | 'lookup'> = {}): Promise<AgentCardInfo> {
    const send = options.fetch ?? fetch;
    const allowedHosts = options.allowedHosts ?? [];
    let last: CallError | null = null;
    for (const address of cardAddresses(given, allowedHosts)) {
        let response: Response;
        try {
            response = await getCard(address, send, allowedHosts, options.lookup);
        } catch (cause) {
            if (cause instanceof CallError && cause.code === 'not_allowed') throw cause;
            last = cause instanceof CallError ? cause : new CallError('unreachable', `${address} could not be reached: ${reasonOf(cause)}`, { cause });
            continue;
        }
        if (response.status !== 200) {
            await response.body?.cancel();
            last = new CallError('no_card', `No agent card at ${address} (it answered ${response.status}).`);
            continue;
        }
        const bytes = await readCapped(response, MAX_CARD_BYTES, () => new CallError('no_card', `${address} holds more than an agent card.`));
        const card = parseJson(bytes);
        // An endpoint can answer a GET with JSON that is not its card; the well-known paths may still hold it.
        if (!isRecord(card) || typeof card['name'] !== 'string' || card['name'].trim() === '') {
            last = new CallError('no_card', `${address} does not hold an A2A agent card.`);
            continue;
        }
        const { endpoint, version } = endpointOf(card, allowedHosts);
        return { cardUrl: address, name: card['name'].split(/\s+/).join(' ').slice(0, 120), endpoint, version, sha256: sha256Hex(bytes) };
    }
    throw last ?? new CallError('no_card', 'No agent card was found there.');
}

function textsOf(parts: unknown): string[] {
    if (!Array.isArray(parts)) return [];
    return parts.flatMap((part) => (isRecord(part) && typeof part['text'] === 'string' ? [part['text']] : []));
}

const metadataOf = (value: unknown): Record<string, unknown> => (isRecord(value) && isRecord(value['metadata']) ? value['metadata'] : {});

/** The agent's answer as one shape, whichever version spoke and whether a Task or a Message came back. */
function replyOf(result: unknown, version: A2AVersion): Omit<AgentReply, 'agent' | 'sentOn' | 'servedOn' | 'receipt'> & { metadata: Record<string, unknown> } {
    let value = result;
    // v1.0 wraps the answer: { task } or { message }.
    if (version === '1.0' && isRecord(value) && Object.keys(value).length === 1) value = value['task'] ?? value['message'] ?? value;
    if (!isRecord(value)) throw new CallError('bad_reply', 'The agent answered with something that is neither a task nor a message.');

    const metadata: Record<string, unknown> = {};
    const texts: string[] = [];
    const isMessage = 'parts' in value && !('status' in value);
    let state = 'completed';
    if (isMessage) {
        texts.push(...textsOf(value['parts']));
        Object.assign(metadata, metadataOf(value));
    } else {
        const status = isRecord(value['status']) ? value['status'] : {};
        // v1.0 writes states as TASK_STATE_INPUT_REQUIRED, v0.3 as input-required.
        state = String(status['state'] ?? 'unknown').replace(/^TASK_STATE_/, '').toLowerCase().replaceAll('_', '-');
        if (isRecord(status['message'])) {
            texts.push(...textsOf(status['message']['parts']));
            Object.assign(metadata, metadataOf(status['message']));
        }
        for (const artifact of Array.isArray(value['artifacts']) ? value['artifacts'] : []) {
            texts.push(...textsOf(isRecord(artifact) ? artifact['parts'] : undefined).filter((text) => !texts.includes(text)));
            Object.assign(metadata, metadataOf(artifact));
        }
        Object.assign(metadata, metadataOf(value));
    }
    const text = texts
        .map((entry) => entry.trim())
        .filter((entry) => entry !== '')
        .join('\n');
    const taskId = isMessage ? value['taskId'] : value['id'];
    return {
        state,
        text: text.slice(0, MAX_REPLY_TEXT),
        taskId: typeof taskId === 'string' ? taskId : null,
        contextId: typeof value['contextId'] === 'string' ? value['contextId'] : null,
        metadata,
    };
}

function receiptOf(metadata: Record<string, unknown>): { servedOn: Lane | null; receipt: ReceiptReference | null } {
    const data = metadata[RECEIPT_EXTENSION];
    if (!isRecord(data)) return { servedOn: null, receipt: null };
    const level = data['trustLevel'];
    const servedOn = level === 'verified' || level === 'peer' || level === 'public' ? level : null;
    const hash = data['receiptHash'];
    if (typeof hash !== 'string' || !SHA256_HEX.test(hash)) return { servedOn, receipt: null };
    const prevHash = data['prevHash'];
    const verifyUrl = data['verifyUrl'];
    return {
        servedOn,
        receipt: {
            hash,
            prevHash: typeof prevHash === 'string' && SHA256_HEX.test(prevHash) ? prevHash : null,
            verifyUrl: typeof verifyUrl === 'string' && verifyUrl.startsWith('https://') ? verifyUrl : null,
        },
    };
}

function messageBody(text: string, version: A2AVersion, contextId: string | undefined): string {
    const base = { messageId: randomUUID(), ...(contextId === undefined ? {} : { contextId }) };
    if (version === '1.0') {
        const message = { ...base, role: 'ROLE_USER', parts: [{ text }] };
        return JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'SendMessage', params: { message } });
    }
    const message = { ...base, kind: 'message', role: 'user', parts: [{ kind: 'text', text }] };
    return JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'message/send', params: { message, configuration: { blocking: true } } });
}

function decodeBase64Json(value: string): unknown {
    try {
        return JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as unknown;
    } catch (cause) {
        if (cause instanceof SyntaxError) return undefined;
        throw cause;
    }
}

function formatMicroCcd(amount: bigint): string {
    const whole = amount / MICRO_CCD_PER_CCD;
    const fraction = (amount % MICRO_CCD_PER_CCD).toString().padStart(6, '0').replace(/0+$/, '');
    return fraction === '' ? `${whole} CCD` : `${whole}.${fraction} CCD`;
}

/** The price a 402 names: x402 v2 puts it in the PAYMENT-REQUIRED header, v1 in the body. */
function priceOf(header: string | null, body: unknown): PriceAsked | null {
    const declared = header === null ? body : decodeBase64Json(header);
    const accepts = isRecord(declared) && Array.isArray(declared['accepts']) ? declared['accepts'] : [];
    const first: unknown = accepts[0];
    if (!isRecord(first)) return null;
    const amount = first['amount'] ?? first['maxAmountRequired'];
    const asset = first['asset'];
    if (typeof amount !== 'string' || !WHOLE_AMOUNT.test(amount) || typeof asset !== 'string') return null;
    const network = typeof first['network'] === 'string' ? first['network'] : null;
    const payTo = typeof first['payTo'] === 'string' ? first['payTo'] : null;
    const said = asset === 'CCD' ? formatMicroCcd(BigInt(amount)) : `${amount} of the smallest unit of ${asset}`;
    return { amount, asset, network, payTo, said: network === null ? said : `${said} on ${network}` };
}

async function refusalBody(response: Response): Promise<{ error: string | null; detail: string | null; json: unknown }> {
    const bytes = await readCapped(response, MAX_CARD_BYTES, () => new CallError('bad_reply', 'The refusal was too large to read.'));
    const json = parseJson(bytes);
    const error = isRecord(json) && typeof json['error'] === 'string' ? json['error'] : null;
    const detail = isRecord(json) && typeof json['detail'] === 'string' ? json['detail'] : null;
    return { error, detail, json };
}

/** A refusal in words an agent, and the person who runs it, can act on. */
async function refusalOf(response: Response, name: string, lane: Lane): Promise<CallError> {
    const status = response.status;
    if (status === 402) {
        const { json } = await refusalBody(response);
        const price = priceOf(response.headers.get('PAYMENT-REQUIRED'), json);
        const asked = price === null ? 'asks to be paid' : `asks for ${price.said}`;
        return new CallError('payment_required', `${name} ${asked} before it answers. Nothing was paid.`, price === null ? {} : { price });
    }
    if (status === 429) {
        await response.body?.cancel();
        const after = response.headers.get('Retry-After');
        return new CallError('rate_limited', `${name} is taking no more messages from this caller for now${after === null ? '' : `; try again in ${after} seconds`}.`);
    }
    if (status !== 401 && status !== 403) {
        await response.body?.cancel();
        return new CallError('remote_error', `${name} answered ${status}.`);
    }
    const { error, detail } = await refusalBody(response);
    const why = `${error ?? `it answered ${status}`}${detail === null ? '' : `, ${detail}`}`;
    if (error === 'bad_peer_token') return new CallError('token_refused', `${name} refused the token: its owner revoked it, or never issued it.`);
    if (error === 'revoked') {
        return new CallError('revoked', `${name} turned this agent away: its entry on Concordium is revoked, or its key is no longer bound to its owner (${why}).`);
    }
    if (error === 'owner_denied') return new CallError('unauthorized', `The owner of ${name} has turned this agent's owner away.`);
    if (error === 'owner_fact_missing') return new CallError('unauthorized', `${name} asks for a proved fact about this agent's owner that the owner has not proved (${why}).`);
    if (lane === 'public') {
        return new CallError(
            'proof_required',
            `${name} answers only callers it can identify. Ask its owner for a token, or give this agent a verified owner with linkgate link and set its key and badge.`
        );
    }
    if (lane === 'peer') return new CallError('unauthorized', `${name} did not let this agent in with its token (${why}).`);
    return new CallError('unauthorized', `${name} did not accept this agent's proof (${why}).`);
}

/**
 * Sends one text message to the agent behind `cardUrl` and waits for its answer. Nothing is ever paid: a
 * Playdeck that asks to be paid ends the call with `payment_required` and its price. Throws CallError.
 */
export async function callAgent(cardUrl: string, text: string, options: CallOptions & { contextId?: string } = {}): Promise<AgentReply> {
    const send = options.fetch ?? fetch;
    if ((options.signer === undefined) !== (options.badge === undefined)) throw new Error('a key signs only together with its badge: set both or neither');
    const agent = await fetchCard(cardUrl, options);
    const endpoint = new URL(agent.endpoint);
    const token = options.peerTokenFor?.(endpoint);
    const lane: Lane = options.signer !== undefined ? 'verified' : token !== undefined ? 'peer' : 'public';

    const headers = new Headers({
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'A2A-Version': agent.version,
        // Section 3.2.6: the extensions this client understands, so the answer may carry the receipt.
        'A2A-Extensions': RECEIPT_EXTENSION,
    });
    // A signed request always takes the badge path at a gate, so a token beside it would only be one more secret sent.
    if (lane === 'peer' && token !== undefined) headers.set('Authorization', `Bearer ${token}`);
    const sender =
        options.signer !== undefined && options.badge !== undefined
            ? createAgentFetch({ signer: options.signer, badge: options.badge, prove: 'always', fetch: send })
            : send;

    // The endpoint passed whyNotAllowed when the card was read; what its name resolves to is checked now, just before the call.
    const unreachable = await whyNotReachable(agent.endpoint, options.allowedHosts ?? [], options.lookup);
    if (unreachable !== null) throw new CallError('not_allowed', `The card names its endpoint at ${agent.endpoint}. ${unreachable}`);

    let response: Response;
    try {
        // A redirect would carry the proof or the token on to an address nobody chose.
        response = await sender(agent.endpoint, {
            method: 'POST',
            headers,
            body: messageBody(text, agent.version, options.contextId),
            redirect: 'manual',
            signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
    } catch (cause) {
        throw new CallError('unreachable', `${agent.name} could not be reached at ${agent.endpoint}: ${reasonOf(cause)}`, { cause });
    }
    if (response.status < 200 || response.status >= 300) throw await refusalOf(response, agent.name, lane);

    const envelope = parseJson(await readCapped(response, MAX_REPLY_BYTES, () => new CallError('bad_reply', `${agent.name} answered with more than a message.`)));
    if (!isRecord(envelope)) throw new CallError('bad_reply', `${agent.name} did not answer with JSON-RPC.`);
    if (isRecord(envelope['error'])) {
        const said = String(envelope['error']['message'] ?? 'an error').slice(0, 200);
        // -32603 is JSON-RPC 2.0's internal error (§5.1): the other side failed, it did not say no.
        if (envelope['error']['code'] === -32603) throw new CallError('remote_error', `${agent.name} failed on its side and did not answer: ${said}`);
        throw new CallError('refused', `${agent.name} said: ${said}`);
    }
    const { metadata, ...reply } = replyOf(envelope['result'], agent.version);
    return { agent, sentOn: lane, ...receiptOf(metadata), ...reply };
}
