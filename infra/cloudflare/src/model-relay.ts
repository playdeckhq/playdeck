/**
 * The model relay: the API container asks the model through here, in the request shapes it already uses, and the
 * Worker answers through its AI binding. The binding needs no account token, so a revoked or expired token can no
 * longer take the agent's chat down.
 *
 * Paths, under MODEL_RELAY_PREFIX:
 *   v1/chat/completions   OpenAI-compatible chat, streamed or not (the model's own answer is passed through). With a chat
 *                         upstream set, chat goes there first and falls back to the binding (see chatUpstream).
 *   v1/embeddings         OpenAI-compatible embeddings (turned into the OpenAI list shape)
 *   run/<model>           a model's own input and output, wrapped as { success, result } (voice notes)
 */

export const MODEL_RELAY_PREFIX = '/model-relay/ai/';

/**
 * A key shorter than this is refused as unset: the relay spends the account's money, so a weak or empty key must
 * never open it.
 */
const SHORTEST_KEY = 32;

/** An OpenAI-compatible endpoint chat is sent to before the binding. Kept in Worker secrets, never in the repo. */
export interface ChatUpstream {
    url: string;
    key: string;
    model: string;
}

interface RelayEnv {
    AI: Ai;
    CUSTOM_LLM_API_KEY: string | undefined;
    upstream?: ChatUpstream | undefined;
    fetcher?: typeof fetch;
}

// How long the upstream may take to start answering before the binding answers instead. A streamed answer starts with
// its first tokens; a whole answer arrives at once, so it gets longer. Both stay well under the API's 60 s per call,
// which leaves the binding time to answer.
export const UPSTREAM_STREAM_START_MS = 20_000;
export const UPSTREAM_WHOLE_ANSWER_MS = 30_000;

const errorReply = (status: number, message: string) => Response.json({ error: { message } }, { status });

async function sameKey(given: string, expected: string): Promise<boolean> {
    const encoder = new TextEncoder();
    // Compared as digests so the lengths match and the time taken says nothing about how much of the key was right.
    const [a, b] = await Promise.all([
        crypto.subtle.digest('SHA-256', encoder.encode(given)),
        crypto.subtle.digest('SHA-256', encoder.encode(expected)),
    ]);
    return crypto.subtle.timingSafeEqual(a, b);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The chat upstream's answer, or null when it failed, refused or was too slow to start, so the binding answers instead.
 * Its model replaces the one asked for: the API names the binding's model, which the upstream does not have.
 */
async function chatUpstream(env: RelayEnv, body: Record<string, unknown>): Promise<Response | null> {
    const upstream = env.upstream;
    if (!upstream) return null;
    const streamed = body.stream === true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), streamed ? UPSTREAM_STREAM_START_MS : UPSTREAM_WHOLE_ANSWER_MS);
    try {
        const answer = await (env.fetcher ?? fetch)(`${upstream.url.replace(/\/+$/, '')}/chat/completions`, {
            method: 'POST',
            headers: { authorization: `Bearer ${upstream.key}`, 'content-type': 'application/json' },
            body: JSON.stringify({ ...body, model: upstream.model }),
            signal: controller.signal,
        });
        if (!answer.ok) {
            console.warn('model relay: the chat upstream answered', answer.status, '- the binding answers instead');
            return null;
        }
        if (streamed) {
            return new Response(answer.body, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
        }
        // Read here, inside the time limit, so a whole answer that stalls falls back too.
        return Response.json(await answer.json());
    } catch (error) {
        console.warn('model relay: the chat upstream failed or was too slow - the binding answers instead', error);
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function chat(env: RelayEnv, body: Record<string, unknown>): Promise<Response> {
    const { model, ...inputs } = body;
    if (typeof model !== 'string' || !model) return errorReply(400, 'model is required');
    const fromUpstream = await chatUpstream(env, body);
    if (fromUpstream) return fromUpstream;
    const answer: unknown = await env.AI.run(model, inputs);
    if (answer instanceof ReadableStream) {
        return new Response(answer, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
    }
    return Response.json(answer);
}

async function embeddings(env: RelayEnv, body: Record<string, unknown>): Promise<Response> {
    const { model, input } = body;
    if (typeof model !== 'string' || !model) return errorReply(400, 'model is required');
    const texts = Array.isArray(input) ? input : [input];
    if (!texts.length || !texts.every((text) => typeof text === 'string')) {
        return errorReply(400, 'input must be a string or a list of strings');
    }
    const answer = await env.AI.run(model, { text: texts });
    const vectors = answer.data;
    if (!Array.isArray(vectors)) return errorReply(502, 'the model returned no vectors');
    return Response.json({
        object: 'list',
        model,
        data: vectors.map((embedding, index) => ({ object: 'embedding', index, embedding })),
        usage: { prompt_tokens: 0, total_tokens: 0 },
    });
}

async function run(env: RelayEnv, model: string, body: Record<string, unknown>): Promise<Response> {
    if (!model) return errorReply(400, 'model is required');
    const result = await env.AI.run(model, body);
    return Response.json({ success: true, result, errors: [], messages: [] });
}

/** Answers a request whose path starts with MODEL_RELAY_PREFIX. */
export async function relayModel(request: Request, env: RelayEnv): Promise<Response> {
    const expected = env.CUSTOM_LLM_API_KEY ?? '';
    if (expected.length < SHORTEST_KEY) return errorReply(503, 'the model relay is not configured');
    const given = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (!(await sameKey(given, expected))) return errorReply(401, 'not allowed');
    if (request.method !== 'POST') return errorReply(405, 'POST only');

    let body: unknown;
    try {
        body = await request.json();
    } catch {
        return errorReply(400, 'the body is not JSON');
    }
    if (!isRecord(body)) return errorReply(400, 'the body must be a JSON object');

    const route = new URL(request.url).pathname.slice(MODEL_RELAY_PREFIX.length);
    try {
        if (route === 'v1/chat/completions') return await chat(env, body);
        if (route === 'v1/embeddings') return await embeddings(env, body);
        if (route.startsWith('run/')) return await run(env, decodeURIComponent(route.slice('run/'.length)), body);
        return errorReply(404, 'no such model route');
    } catch (error) {
        console.error('model relay: the model call failed', route, error);
        return errorReply(502, error instanceof Error ? error.message : 'the model call failed');
    }
}
