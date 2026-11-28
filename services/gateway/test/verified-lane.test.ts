import { createHash } from 'node:crypto';

import { contentDigest } from '@linkgate/core';
import { ethCall, FakeRegistry, NOW, OWNER, ETH_BADGE } from '@linkgate/gate/testing';
import type { GateReceipt } from '@linkgate/gate/web';
import type { FacilitatorClient } from '@x402/core/server';
import { describe, expect, it } from 'vitest';

import { createGateway } from '../src/app';
import { personaDoors } from '../src/door';
import { NETWORK, settlementOf } from '../src/pay';
import { CHAIN_START, chainHolds, hashReceipt, type ChainedReceipt } from '../src/receipts';

const USER = '3c000ac7-9ca4-493c-8d8e-89cdc5d45b60';
const ORIGIN = 'https://agents.example.com';
const A2A = `${ORIGIN}/api/persona/${USER}/a2a/v1`;
const DOOR = `${ORIGIN}/mcp/${USER}`;
const GATE_KEY = 'test-gate-key';
const RPC = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'Can we meet?' }] } } });
const ASK = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'ask', arguments: { message: 'When is Alex free?' } } });
const TRANSFER = '5d3fe4e771f143861d0d98b232d2d815981b10e1372e3f20fd82813fb972eb2d';
const SPONSOR = '4dNQFGn6LsqmGmXe4a949WFqq3MQCMkxpVTaqXUCcnUcxb9gtz';
const digestOf = (body: string) => contentDigest(new TextEncoder().encode(body));

/** What the open lane answers a verified agent's plain message (agent/a2a_open.py), in the v0.3 shape. */
const ANSWERED = () =>
    Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
            kind: 'task',
            id: 'task-1',
            contextId: 'thread-1',
            status: { state: 'completed', message: { kind: 'message', role: 'agent', parts: [{ kind: 'text', text: 'Tuesday at 10 works.' }] } },
            artifacts: [{ artifactId: 'a1', name: 'reply', parts: [{ kind: 'text', text: 'Tuesday at 10 works.' }] }],
        },
    });
const REFUSED = () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Send the message as text.', data: { reason: 'no_text' } } });
const sse = (...events: unknown[]) => () =>
    new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });

function fakeApi(options: { price?: string | null; answer?: () => Response } = {}) {
    const seen: { path: string; headers: Headers; body: string }[] = [];
    const send: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const body = typeof init?.body === 'string' ? init.body : init?.body instanceof ArrayBuffer ? new TextDecoder().decode(init.body) : '';
        seen.push({ path: url.pathname, headers: new Headers(init?.headers), body });
        if (url.pathname.endsWith('/door/reach')) return Response.json({ level: null });
        if (url.pathname.endsWith('/price')) return Response.json({ micro_ccd: options.price ?? null, pay_to: OWNER });
        if (url.pathname.endsWith('/paid')) return Response.json({ recorded: true });
        return (options.answer ?? ANSWERED)();
    };
    return { send, to: (ending: string) => seen.filter((call) => call.path.endsWith(ending)) };
}

function facilitator() {
    const asked = { verify: 0, settle: 0 };
    const client: FacilitatorClient = {
        verify: async () => {
            asked.verify += 1;
            return { isValid: true, payer: OWNER };
        },
        settle: async () => {
            asked.settle += 1;
            return { success: true, transaction: TRANSFER, network: NETWORK, payer: OWNER };
        },
        getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK, extra: { feePayer: SPONSOR } }], extensions: [], signers: { 'ccd:*': [SPONSOR] } }),
    };
    return { client, asked };
}

function gateway(api = fakeApi(), paid = false) {
    const written: GateReceipt[] = [];
    const bank = facilitator();
    const app = createGateway({
        upstream: 'http://persona.internal:8000',
        gateKey: GATE_KEY,
        gate: {
            network: 'testnet',
            reader: new FakeRegistry(),
            now: NOW,
            receipts: { write: async (receipt) => void written.push(receipt) },
            door: personaDoors({ upstream: 'http://persona.internal:8000', gateKey: GATE_KEY, fetch: api.send }),
        },
        open: { peers: true, publicPerMinute: 5 },
        ...(paid ? { payments: { facilitator: bank.client, tokens: { listed: async () => true } } } : {}),
        fetch: api.send,
    });
    return { app, api, written, bank };
}

/** The same signed call again, carrying a payment for exactly what the 402 asked. */
async function paying(asked: Response, body: string): Promise<Request> {
    const header = asked.headers.get('payment-required');
    if (header === null) throw new Error('the answer names no price');
    const offer = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as { resource: unknown; accepts: unknown[] };
    const payment = { x402Version: 2, resource: offer.resource, accepted: offer.accepts[0], payload: { signedTransaction: 'a transfer signed by the buyer' } };
    const signed = await ethCall({ url: A2A, body });
    const request = new Request(signed, { headers: new Headers(signed.headers) });
    request.headers.set('PAYMENT-SIGNATURE', Buffer.from(JSON.stringify(payment)).toString('base64'));
    return request;
}

describe('the digest of the request a verified agent signed', () => {
    it('is passed to the API and written on the gate line', async () => {
        const { app, api, written } = gateway();
        expect((await app.request(await ethCall({ url: A2A, body: RPC }))).status).toBe(200);
        const [delivered] = api.to('/a2a/v1');
        expect(delivered?.headers.get('X-Caller-Lane')).toBe('verified');
        expect(delivered?.headers.get('X-Verified-Request-Digest')).toBe(digestOf(RPC));
        expect(written).toMatchObject([{ allowed: true, badge: ETH_BADGE, requestDigest: digestOf(RPC) }]);
    });

    it('is the gate’s alone: one a caller writes is replaced on the badge path and dropped on an open lane', async () => {
        const { app, api, written } = gateway();
        const signed = await ethCall({ url: A2A, body: RPC });
        const forged = new Request(signed, { headers: new Headers(signed.headers) });
        forged.headers.set('X-Verified-Request-Digest', digestOf('something else'));
        await app.request(forged);
        await app.request(new Request(A2A, { method: 'POST', headers: { 'X-Verified-Request-Digest': digestOf(RPC) }, body: RPC }));

        const [verified, unsigned] = api.to('/a2a/v1');
        expect(verified?.headers.get('X-Verified-Request-Digest')).toBe(digestOf(RPC));
        expect(unsigned?.headers.get('X-Caller-Lane')).toBe('public');
        expect(unsigned?.headers.get('X-Verified-Request-Digest')).toBeNull();
        expect(written[1]).not.toHaveProperty('requestDigest');
    });
});

describe('a verified agent at the MCP door', () => {
    it('reaches an answer: its ask goes on as the verified lane and the open lane’s answer comes back', async () => {
        const { app, api } = gateway();
        const response = await app.request(await ethCall({ url: DOOR, body: ASK }));
        expect(response.status).toBe(200);
        const { result } = (await response.json()) as { result: { isError: boolean; structuredContent: { answer: string; state: string; context_id: string } } };
        expect(result.isError).toBe(false);
        expect(result.structuredContent).toMatchObject({ answer: 'Tuesday at 10 works.', state: 'completed', context_id: 'thread-1' });

        const [delivered] = api.to('/a2a/v1');
        expect(delivered?.headers.get('X-Caller-Lane')).toBe('verified');
        expect(delivered?.headers.get('X-Verified-Agent-Badge')).toBe(ETH_BADGE);
        // The proof covered the MCP request the caller signed; the door built the A2A message from it.
        expect(delivered?.headers.get('X-Verified-Request-Digest')).toBe(digestOf(ASK));
        const sent = JSON.parse(delivered?.body ?? '{}') as { params: { message: { metadata?: unknown } } };
        expect(sent.params.message.metadata).toBeUndefined();
    });
});

describe('a paid call the Playdeck refuses', () => {
    it('is not settled: the caller gets the refusal as the API said it, and keeps its money', async () => {
        const { app, api, bank } = gateway(fakeApi({ price: '20000', answer: REFUSED }), true);
        const asked = await app.request(await ethCall({ url: A2A, body: RPC }));
        expect(asked.status).toBe(402);

        const response = await app.request(await paying(asked, RPC));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Send the message as text.', data: { reason: 'no_text' } } });
        expect(settlementOf(response)).toBeNull();
        expect(bank.asked).toEqual({ verify: 1, settle: 0 });
        expect(api.to('/paid')).toHaveLength(0);
    });

    it('is settled when answered, as before', async () => {
        const { app, api, bank } = gateway(fakeApi({ price: '20000' }), true);
        const response = await app.request(await paying(await app.request(await ethCall({ url: A2A, body: RPC })), RPC));
        expect(response.status).toBe(200);
        expect(settlementOf(response)).toEqual({ transaction: TRANSFER });
        expect(bank.asked.settle).toBe(1);
        expect(api.to('/paid')).toHaveLength(1);
    });

    it('is not settled when a stream carries only a refusal, and is when it carries an answer', async () => {
        const refusal = { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Send the message as text.' } };
        const refused = gateway(fakeApi({ price: '20000', answer: sse(refusal) }), true);
        const first = await refused.app.request(await paying(await refused.app.request(await ethCall({ url: A2A, body: RPC })), RPC));
        expect(first.status).toBe(200);
        expect(first.headers.get('content-type')).toContain('text/event-stream');
        expect(await first.text()).toContain('Send the message as text.');
        expect(refused.bank.asked.settle).toBe(0);

        const answered = gateway(fakeApi({ price: '20000', answer: sse({ jsonrpc: '2.0', id: 1, result: { task: { id: 't' } } }) }), true);
        const second = await answered.app.request(await paying(await answered.app.request(await ethCall({ url: A2A, body: RPC })), RPC));
        expect(settlementOf(second)).toEqual({ transaction: TRANSFER });
        expect(answered.bank.asked.settle).toBe(1);
    });
});

/** A task the open lane ended without an answer, as a JSON-RPC result. */
const ended = (result: unknown) => () => Response.json({ jsonrpc: '2.0', id: 1, result });
const v03Task = (state: string) => ({ kind: 'task', id: 'task-1', contextId: 'thread-1', status: { state, message: { kind: 'message', role: 'agent', parts: [{ kind: 'text', text: 'This persona has answered all it can today. Try again tomorrow.' }] } } });
const v1Task = (state: string) => ({ id: 'task-1', contextId: 'thread-1', status: { state } });

async function paidCall(answer: () => Response) {
    const { app, api, bank } = gateway(fakeApi({ price: '20000', answer }), true);
    const response = await app.request(await paying(await app.request(await ethCall({ url: A2A, body: RPC })), RPC));
    return { response, api, bank };
}

describe('a paid call the open lane ends without an answer', () => {
    it('is not settled when the task was rejected or failed, in either version and either shape', async () => {
        const endings = [
            v03Task('rejected'),
            v03Task('failed'),
            { task: v1Task('TASK_STATE_REJECTED') },
            { task: v1Task('TASK_STATE_FAILED') },
            v1Task('TASK_STATE_FAILED'),
        ];
        for (const result of endings) {
            const { response, api, bank } = await paidCall(ended(result));
            expect(response.status).toBe(200);
            expect(await response.json()).toEqual({ jsonrpc: '2.0', id: 1, result });
            expect(settlementOf(response)).toBeNull();
            expect(bank.asked.settle).toBe(0);
            expect(api.to('/paid')).toHaveLength(0);
        }
    });

    it('is not settled when a stream ends in a refusal with no answer on the way, and is when it carries one', async () => {
        const working = { jsonrpc: '2.0', id: 1, result: { kind: 'status-update', taskId: 'task-1', status: { state: 'working' }, final: false } };
        const failed = { jsonrpc: '2.0', id: 1, result: { statusUpdate: { taskId: 'task-1', status: { state: 'TASK_STATE_FAILED' } } } };
        for (const stream of [sse({ jsonrpc: '2.0', id: 1, result: { task: v1Task('TASK_STATE_REJECTED') } }), sse(working, failed)]) {
            const { response, bank } = await paidCall(stream);
            expect(response.status).toBe(200);
            expect(response.headers.get('content-type')).toContain('text/event-stream');
            expect(bank.asked.settle).toBe(0);
        }

        const answered = await paidCall(sse(working, { jsonrpc: '2.0', id: 1, result: { task: v1Task('TASK_STATE_COMPLETED') } }));
        expect(settlementOf(answered.response)).toEqual({ transaction: TRANSFER });
        const completedThenFailed = await paidCall(sse({ jsonrpc: '2.0', id: 1, result: v03Task('completed') }, failed));
        expect(completedThenFailed.bank.asked.settle).toBe(1);
    });
});

describe('the digest on a gate line', () => {
    const line = (digest?: string): GateReceipt => ({
        at: '2026-11-23T10:00:00.000Z',
        method: 'POST',
        path: `/api/persona/${USER}/a2a/v1`,
        allowed: true,
        error: null,
        badge: ETH_BADGE,
        ownerAccount: OWNER,
        ...(digest === undefined ? {} : { requestDigest: digest }),
    });
    const chained = (receipt: GateReceipt): ChainedReceipt => ({ ...receipt, prev: CHAIN_START, hash: hashReceipt(CHAIN_START, receipt) });

    it('is covered by the line’s hash, so it cannot be changed in an anchored record', () => {
        const written = chained(line(digestOf(RPC)));
        expect(chainHolds([written])).toBe(true);
        expect(chainHolds([{ ...written, requestDigest: digestOf('something else') }])).toBe(false);
        expect(chainHolds([{ ...line(), prev: written.prev, hash: written.hash }])).toBe(false);
    });

    it('leaves a line without one hashing exactly as before', () => {
        const before = line();
        const fields = [before.at, before.method, before.path, before.allowed, before.error, before.badge, before.ownerAccount];
        expect(hashReceipt(CHAIN_START, before)).toBe(createHash('sha256').update(CHAIN_START).update(JSON.stringify(fields)).digest('hex'));
    });
});
