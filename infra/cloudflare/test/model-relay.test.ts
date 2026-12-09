import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MODEL_RELAY_PREFIX, relayModel } from '../src/model-relay';

// Workers give crypto.subtle a timingSafeEqual that Node lacks; a plain byte compare stands in for it here.
const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => Buffer.from(a).equals(Buffer.from(b));

const KEY = 'k'.repeat(40);
const upstream = { url: 'https://upstream.example/v1/', key: 'up-key', model: 'small-model' };

function chatRequest(body: Record<string, unknown>): Request {
    return new Request(`https://api.example${MODEL_RELAY_PREFIX}v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });
}

function binding(seen: unknown[]): Ai {
    return {
        run: async (model: string, inputs: unknown) => {
            seen.push({ model, inputs });
            return { choices: [{ message: { role: 'assistant', content: 'from the binding' } }] };
        },
    } as unknown as Ai;
}

test('chat goes to the upstream first, with its own model and key', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetcher = (async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return Response.json({ choices: [{ message: { role: 'assistant', content: 'from the upstream' } }] });
    }) as unknown as typeof fetch;
    const seen: unknown[] = [];
    const answer = await relayModel(chatRequest({ model: '@cf/binding-model', messages: [] }), {
        AI: binding(seen), CUSTOM_LLM_API_KEY: KEY, upstream, fetcher,
    });
    const json = (await answer.json()) as { choices: Array<{ message: { content: string } }> };
    assert.equal(json.choices[0].message.content, 'from the upstream');
    assert.equal(calls[0].url, 'https://upstream.example/v1/chat/completions');
    assert.equal(new Headers(calls[0].init.headers).get('authorization'), 'Bearer up-key');
    assert.equal(JSON.parse(String(calls[0].init.body)).model, 'small-model');
    assert.equal(seen.length, 0);
});

test('an upstream error falls back to the binding with the model the API asked for', async () => {
    const fetcher = (async () => new Response('overloaded', { status: 503 })) as unknown as typeof fetch;
    const seen: Array<{ model: string }> = [];
    const answer = await relayModel(chatRequest({ model: '@cf/binding-model', messages: [] }), {
        AI: binding(seen), CUSTOM_LLM_API_KEY: KEY, upstream, fetcher,
    });
    const json = (await answer.json()) as { choices: Array<{ message: { content: string } }> };
    assert.equal(json.choices[0].message.content, 'from the binding');
    assert.equal(seen[0].model, '@cf/binding-model');
});

test('an upstream that cannot be reached falls back to the binding', async () => {
    const fetcher = (async () => {
        throw new TypeError('network down');
    }) as unknown as typeof fetch;
    const seen: unknown[] = [];
    const answer = await relayModel(chatRequest({ model: '@cf/binding-model', messages: [], stream: true }), {
        AI: binding(seen), CUSTOM_LLM_API_KEY: KEY, upstream, fetcher,
    });
    assert.equal(answer.status, 200);
    assert.equal(seen.length, 1);
});

test('a streamed upstream answer is passed through as an event stream', async () => {
    const fetcher = (async () => new Response('data: {"choices":[]}\n\ndata: [DONE]\n\n', { status: 200 })) as unknown as typeof fetch;
    const answer = await relayModel(chatRequest({ model: '@cf/binding-model', messages: [], stream: true }), {
        AI: binding([]), CUSTOM_LLM_API_KEY: KEY, upstream, fetcher,
    });
    assert.equal(answer.headers.get('content-type'), 'text/event-stream');
    assert.match(await answer.text(), /\[DONE\]/);
});

test('without an upstream, chat stays on the binding', async () => {
    const seen: unknown[] = [];
    await relayModel(chatRequest({ model: '@cf/binding-model', messages: [] }), { AI: binding(seen), CUSTOM_LLM_API_KEY: KEY });
    assert.equal(seen.length, 1);
});
