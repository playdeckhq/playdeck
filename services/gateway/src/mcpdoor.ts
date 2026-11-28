import { randomUUID } from 'node:crypto';

import type { Context, Hono } from 'hono';

import { plainPersonaId } from './personaid';

// Any MCP client can ask a persona through the gate with one address and nothing to install: an MCP server over
// streamable HTTP at /mcp/<user id>, with one tool, `ask`. A call is carried to the persona's A2A endpoint as one
// message and goes through exactly the gate decision a direct A2A call gets (app.ts hands this door its own `pass`):
// the owner's door rule, the same lanes (a signed request: verified owner or Agent ID; a bearer token the owner issued:
// known agent; nothing: public), the same limits per caller, the same refusal of a price this door cannot take, and
// the same receipt and line in the owner's call list, under this address.
//
// Spec: https://modelcontextprotocol.io/specification/2025-06-18/basic/transports (streamable HTTP), and the server
// features in .../server/tools. The server is stateless: it issues no session id and keeps nothing between requests,
// so a restart loses nothing and tools/call is answered without an initialize first. Every call is checked by the
// gate on its own, as a signed request has to be, so a session would add state and no safety.
//
// A refusal by the gate is answered as a tool result with isError set and the gate's reason in words, never as an
// HTTP error: an MCP client reads a 401 as "start an OAuth sign-in", and a no-code client shows a tool result to its
// person. Only a request that is not MCP at all gets a transport error.

/** One call through the gate from any door to a persona: what the caller sent, and what goes on to the API. */
export interface PersonaCall {
    userId: string;
    /** The request as the caller sent it, at the address it called, with its own body: what it signed and what the gate checks. */
    checked: Request;
    /** Where on the API the call goes, and what is sent there. */
    upstreamPath: string;
    headers: Headers;
    body: ArrayBuffer;
    /** A persona whose owner asks a price is charged, or refused for it. */
    priced: boolean;
    /** The open lanes (known agent, Agent ID, public) apply. */
    open: boolean;
    /** False for a door whose callers cannot pay: a price is refused in words, never answered with a 402 to pay. */
    payable: boolean;
    signal?: AbortSignal;
}

/** The gate's decision and the call itself, as app.ts makes them for its own A2A route. */
export type PassPersonaCall = (c: Context, call: PersonaCall) => Promise<Response>;

export interface McpDoorOptions {
    pass: PassPersonaCall;
    /** The address the caller called, among the gateway's public names: what a signed request was signed for. */
    asCalled: (c: Context) => URL;
    /** The origins a web page may call this door from. A request with any other Origin header is refused. */
    allowedOrigins: readonly string[];
    /** How long a persona has to answer. Tests pass their own. */
    answerTimeoutMs?: number;
}

/** The streamable HTTP versions, as the outside-tools client speaks them (services/api/agent/brought_servers.py). */
export const MCP_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26'];
const PREFERRED_VERSION = '2025-06-18';
// What a client that sends no version header speaks (streamable HTTP §Protocol Version Header).
const ASSUMED_VERSION = '2025-03-26';

/** A question and its JSON-RPC envelope are a few kilobytes. Anything larger is refused before it is read. */
export const MAX_REQUEST_BYTES = 65_536;
/** The persona takes at most this many characters in one message (services/api/agent/a2a_open.py MAX_TEXT). */
export const MAX_MESSAGE_CHARS = 4000;
/** An A2A answer is a task with the reply in it, twice at most. More than this is not read. */
export const MAX_ANSWER_BYTES = 1_048_576;
/** What of the reply the MCP client is handed, as the persona's outside replies are cut (open_client MAX_REPLY_TEXT). */
export const MAX_ANSWER_CHARS = 4000;
// A persona answers in seconds; one that books a meeting or asks its owner may take a minute.
const ANSWER_TIMEOUT_MS = 120_000;
// A thread id the API made, or one the caller made up to start a thread: short, plain characters.
const CONTEXT_ID = /^[A-Za-z0-9._:-]{1,128}$/;
/** Where a Playdeck puts its receipt in an answer (services/api/agent/a2a_open.py RECEIPT_EXTENSION_URI). */
const RECEIPT_EXTENSION = 'https://www.playdeck.co/a2a/extensions/receipt/v1';
// Matches a receipt hash: a SHA-256 in lower-case hex.
const RECEIPT_HASH = /^[0-9a-f]{64}$/;

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

const ASK_TOOL = {
    name: 'ask',
    title: 'Ask this Playdeck',
    description:
        'Ask this Playdeck a question in plain words and get its answer as text. Its owner decides who it answers: ' +
        'send the bearer token the owner gave you in the Authorization header to be answered as a known agent, or ' +
        'sign the request as an agent with a verified owner on Concordium; with neither you are a public caller and ' +
        'are answered only from what the owner made public. Pass context_id from an earlier answer to go on in the same conversation.',
    inputSchema: {
        type: 'object',
        properties: {
            message: { type: 'string', description: 'The question, in plain words.', minLength: 1, maxLength: MAX_MESSAGE_CHARS },
            context_id: { type: 'string', description: 'The context_id of an earlier answer, to go on in that conversation.', maxLength: 128 },
        },
        required: ['message'],
        additionalProperties: false,
    },
    outputSchema: {
        type: 'object',
        properties: {
            answer: { type: 'string' },
            state: { type: 'string' },
            context_id: { type: ['string', 'null'] },
            receiptHash: { type: 'string', description: 'The Playdeck’s receipt for this answer, when it wrote one.' },
            prevHash: { type: ['string', 'null'] },
            verifyUrl: { type: 'string', description: 'Where anyone can check that receipt.' },
            trustLevel: { type: 'string', description: 'The lane the Playdeck says it answered on.' },
        },
        required: ['answer', 'state', 'context_id'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
} as const;

/** Why the gate turned a caller away, in words a person reads in their MCP client, by the gate's own error code. */
const REFUSED_WORDS: Record<string, string> = {
    agent_proof_required:
        'This Playdeck does not take calls from callers it cannot check. Send the bearer token its owner gave you in the Authorization header, or sign each request as an agent with a verified owner on Concordium.',
    bad_peer_token: 'That bearer token is not one this Playdeck’s owner issued, or the owner revoked it.',
    rate_limited: 'Too many questions from this address. Wait a minute and ask again.',
    payment_required: 'This Playdeck asks a price for each call.',
    paid_calls_need_a_badge: 'This Playdeck asks a price for each call, and takes paid calls only from agents with a badge on Concordium.',
    registry_unavailable: 'The gate could not read Concordium just now, so nobody is let in. Try again in a minute.',
    verification_unavailable: 'The gate could not check or record this call just now, so it was not passed on. Try again in a minute.',
    persona_unreachable: 'This Playdeck could not be reached. Try again later.',
    not_found: 'There is no Playdeck at this address.',
};

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value);

function rpcResult(id: unknown, result: JsonObject): Response {
    return Response.json({ jsonrpc: '2.0', id, result }, { headers: { 'Cache-Control': 'no-store' } });
}

function rpcError(id: unknown, code: number, message: string, status = 200): Response {
    return Response.json({ jsonrpc: '2.0', id, error: { code, message } }, { status, headers: { 'Cache-Control': 'no-store' } });
}

function toolResult(id: unknown, text: string, isError: boolean, structured?: JsonObject): Response {
    return rpcResult(id, { content: [{ type: 'text', text }], isError, ...(structured === undefined ? {} : { structuredContent: structured }) });
}

function cut(text: string): string {
    return text.length <= MAX_ANSWER_CHARS ? text : `${text.slice(0, MAX_ANSWER_CHARS)}\n[cut to ${MAX_ANSWER_CHARS} characters]`;
}

/** The body of an answer, at most `limit` bytes. Null when there is more: an answer that large is not passed on. */
async function readCapped(response: Response, limit: number): Promise<Uint8Array | null> {
    const declared = Number(response.headers.get('content-length') ?? 0);
    if (declared > limit) {
        await response.body?.cancel();
        return null;
    }
    if (response.body === null) return new Uint8Array();
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
            await reader.cancel();
            return null;
        }
        chunks.push(value);
    }
    const whole = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
        whole.set(chunk, at);
        at += chunk.byteLength;
    }
    return whole;
}

/** The gate's refusal, or the API's, in words, with the step that would let the caller in when the gate names one. */
function refusalWords(status: number, said: unknown, retryAfter: string | null): string {
    const body = isObject(said) ? said : {};
    const error = typeof body.error === 'string' ? body.error : '';
    const own = typeof body.message === 'string' ? body.message : typeof body.detail === 'string' ? body.detail : null;
    const words = [own ?? REFUSED_WORDS[error] ?? `The gate turned this call away (${error || `status ${status}`}).`];
    const agentId = isObject(body.agentId) ? body.agentId : null;
    if (agentId !== null && typeof agentId.message === 'string') words.push(agentId.message);
    const how = [body.how, agentId?.how, body.docs, body.link].find((step): step is string => typeof step === 'string' && step.startsWith('https://'));
    if (how !== undefined) words.push(`How: ${how}`);
    if (retryAfter !== null && /^\d+$/.test(retryAfter)) words.push(`Try again in ${retryAfter} seconds.`);
    return words.join(' ');
}

function textOf(parts: unknown): string {
    if (!Array.isArray(parts)) return '';
    return parts
        .flatMap((part) => (isObject(part) && typeof part.text === 'string' && (part.kind === undefined || part.kind === 'text') ? [part.text] : []))
        .join('\n');
}

interface Receipt {
    receiptHash: string;
    prevHash: string | null;
    verifyUrl: string;
    trustLevel?: string;
}

/**
 * The receipt a Playdeck wrote for this answer, from the receipt extension on the task or on its status message.
 * Null when there is none, or when it is not well formed: a receipt is only passed on as one a caller can check.
 */
function receiptOf(task: JsonObject, status: JsonObject): Receipt | null {
    const fromStatus = isObject(status.message) && isObject(status.message.metadata) ? status.message.metadata[RECEIPT_EXTENSION] : undefined;
    const block = (isObject(task.metadata) ? task.metadata[RECEIPT_EXTENSION] : undefined) ?? fromStatus;
    if (!isObject(block)) return null;
    const { receiptHash, prevHash, verifyUrl, trustLevel } = block;
    if (typeof receiptHash !== 'string' || !RECEIPT_HASH.test(receiptHash)) return null;
    if (typeof verifyUrl !== 'string' || !verifyUrl.startsWith('https://')) return null;
    return {
        receiptHash,
        prevHash: typeof prevHash === 'string' && RECEIPT_HASH.test(prevHash) ? prevHash : null,
        verifyUrl,
        ...(typeof trustLevel === 'string' ? { trustLevel } : {}),
    };
}

/** The persona's reply from an A2A v0.3 answer: its reply artifact, else the message on its status. */
function replyOf(said: unknown): { text: string; state: string; contextId: string | null; isError: boolean; receipt?: Receipt | null } {
    if (!isObject(said)) return { text: 'This Playdeck answered with something that is not A2A.', state: 'failed', contextId: null, isError: true };
    if (isObject(said.error)) {
        const message = typeof said.error.message === 'string' ? said.error.message : 'This Playdeck could not answer.';
        return { text: message, state: 'failed', contextId: null, isError: true };
    }
    const task = said.result;
    if (!isObject(task)) return { text: 'This Playdeck answered with something that is not A2A.', state: 'failed', contextId: null, isError: true };
    const status = isObject(task.status) ? task.status : {};
    const state = typeof status.state === 'string' ? status.state : task.kind === 'message' ? 'completed' : 'unknown';
    const contextId = typeof task.contextId === 'string' ? task.contextId : null;
    const artifacts = Array.isArray(task.artifacts) ? task.artifacts : [];
    const fromArtifacts = artifacts.map((artifact) => (isObject(artifact) ? textOf(artifact.parts) : '')).filter(Boolean).join('\n');
    const fromStatus = isObject(status.message) ? textOf(status.message.parts) : '';
    const fromMessage = task.kind === 'message' ? textOf(task.parts) : '';
    const text = fromArtifacts || fromStatus || fromMessage;
    const receipt = receiptOf(task, status);
    if (state === 'completed') return { text: text || 'This Playdeck answered with no text.', state, contextId, isError: false, receipt };
    if (state === 'working' || state === 'submitted' || state === 'input-required') {
        return { text: text || 'This Playdeck took the question and is still working on it. Ask again later with the same context_id.', state, contextId, isError: false, receipt };
    }
    return { text: text || `This Playdeck did not answer (${state}).`, state, contextId, isError: true, receipt };
}

/** The A2A message the question is carried in: a v0.3 message/send, the form every lane of the persona's endpoint reads. */
function a2aBody(message: string, contextId: string | undefined): ArrayBuffer {
    const envelope = {
        jsonrpc: '2.0',
        id: 1,
        method: 'message/send',
        params: {
            message: {
                kind: 'message',
                messageId: randomUUID(),
                role: 'user',
                parts: [{ kind: 'text', text: message }],
                ...(contextId === undefined ? {} : { contextId }),
            },
        },
    };
    const bytes = new TextEncoder().encode(JSON.stringify(envelope));
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function ask(c: Context, options: McpDoorOptions, userId: string, raw: ArrayBuffer, id: unknown, params: JsonObject): Promise<Response> {
    if (params.name !== 'ask') return rpcError(id, INVALID_PARAMS, `Unknown tool: ${String(params.name).slice(0, 64)}. This server has one tool, ask.`);
    const args = isObject(params.arguments) ? params.arguments : {};
    const message = typeof args.message === 'string' ? args.message.trim() : '';
    if (message === '' || message.length > MAX_MESSAGE_CHARS) return toolResult(id, `Give message as text of 1 to ${MAX_MESSAGE_CHARS} characters.`, true);
    const contextId = args.context_id;
    if (contextId !== undefined && (typeof contextId !== 'string' || !CONTEXT_ID.test(contextId))) {
        return toolResult(id, 'context_id must be the context_id of an earlier answer.', true);
    }

    const timeout = AbortSignal.timeout(options.answerTimeoutMs ?? ANSWER_TIMEOUT_MS);
    const answered = await options.pass(c, {
        userId,
        // The caller's own request, untouched: a signed call was signed over this address and these bytes.
        checked: new Request(options.asCalled(c), { method: 'POST', headers: c.req.raw.headers, body: raw }),
        upstreamPath: `/api/persona/${userId}/a2a/v1`,
        headers: new Headers({ 'Content-Type': 'application/json', Accept: 'application/json' }),
        body: a2aBody(message, contextId),
        priced: true,
        open: true,
        payable: false,
        signal: timeout,
    });
    let body: Uint8Array | null;
    try {
        body = await readCapped(answered, MAX_ANSWER_BYTES);
    } catch {
        return toolResult(id, timeout.aborted ? 'This Playdeck did not answer in time.' : REFUSED_WORDS.persona_unreachable ?? '', true);
    }
    if (body === null) return toolResult(id, 'This Playdeck’s answer was larger than the gate passes on.', true);
    let said: unknown = null;
    try {
        said = JSON.parse(new TextDecoder().decode(body));
    } catch {
        said = null;
    }
    if (answered.status !== 200) {
        if (timeout.aborted) return toolResult(id, 'This Playdeck did not answer in time.', true);
        return toolResult(id, refusalWords(answered.status, said, answered.headers.get('retry-after')), true);
    }
    const reply = replyOf(said);
    const text = cut(reply.text);
    const receipt = reply.receipt ?? null;
    const shown = receipt === null ? text : `${text}\nReceipt ${receipt.receiptHash.slice(0, 8)}… Check it at ${receipt.verifyUrl}`;
    return toolResult(id, shown, reply.isError, { answer: text, state: reply.state, context_id: reply.contextId, ...(receipt ?? {}) });
}

async function handle(c: Context, options: McpDoorOptions): Promise<Response> {
    const userId = plainPersonaId(c);
    if (userId === null) return Response.json({ error: 'not_found' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
    // Streamable HTTP §Security: a server checks the Origin of every request, so a web page the person merely visits
    // cannot use their browser to call it. Clients that are not browsers send none.
    const origin = c.req.header('origin');
    if (origin !== undefined && !options.allowedOrigins.includes(origin)) {
        return Response.json({ error: 'origin_not_allowed' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
    }
    const version = c.req.header('mcp-protocol-version');
    if (version !== undefined && !MCP_VERSIONS.includes(version)) {
        return rpcError(null, INVALID_REQUEST, `MCP version ${version.slice(0, 20)} is not spoken here. Spoken: ${MCP_VERSIONS.join(', ')}.`, 400);
    }
    if (Number(c.req.header('content-length') ?? 0) > MAX_REQUEST_BYTES) return rpcError(null, INVALID_REQUEST, 'The request is too large.', 413);
    const raw = await c.req.arrayBuffer();
    if (raw.byteLength > MAX_REQUEST_BYTES) return rpcError(null, INVALID_REQUEST, 'The request is too large.', 413);

    let message: unknown;
    try {
        message = JSON.parse(new TextDecoder().decode(raw));
    } catch {
        return rpcError(null, PARSE_ERROR, 'The body is not JSON.', 400);
    }
    // Batches were dropped from MCP in 2025-06-18; one message per request keeps one gate decision per call.
    if (!isObject(message) || message.jsonrpc !== '2.0') return rpcError(null, INVALID_REQUEST, 'Send one JSON-RPC 2.0 message.', 400);
    // A notification or a response to the server: accepted, nothing to answer (streamable HTTP §Sending Messages).
    if (typeof message.method !== 'string' || !('id' in message)) return new Response(null, { status: 202 });

    const id = message.id;
    const params = isObject(message.params) ? message.params : {};
    switch (message.method) {
        case 'initialize': {
            const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : ASSUMED_VERSION;
            return rpcResult(id, {
                protocolVersion: MCP_VERSIONS.includes(asked) ? asked : PREFERRED_VERSION,
                capabilities: { tools: { listChanged: false } },
                serverInfo: { name: 'playdeck-gate', title: 'Playdeck', version: '1.0.0' },
                instructions: 'One tool, ask: put a question to this Playdeck. Its owner decides who it answers.',
            });
        }
        case 'ping':
            return rpcResult(id, {});
        case 'tools/list':
            return rpcResult(id, { tools: [ASK_TOOL] });
        case 'tools/call':
            return ask(c, options, userId, raw, id, params);
        default:
            return rpcError(id, METHOD_NOT_FOUND, `${message.method.slice(0, 64)} is not offered here.`);
    }
}

/** Mounts the MCP door on the gateway: POST /mcp/<user id>. */
export function mountMcpDoor(app: Hono, options: McpDoorOptions): void {
    app.post('/mcp/:userId', (c) => handle(c, options));
    // No server-sent stream is offered and no session is kept, so there is nothing to open or to end.
    const notOffered = () => new Response(null, { status: 405, headers: { Allow: 'POST' } });
    app.get('/mcp/:userId', notOffered);
    app.delete('/mcp/:userId', notOffered);
}
