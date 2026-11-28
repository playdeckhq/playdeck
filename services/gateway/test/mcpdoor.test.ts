import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ETH_ACCOUNT, ETH_BADGE, ethCall, FakeRegistry, NOW, OWNER } from '@linkgate/gate/testing';
import type { AgentIdLookup, AgentIdPerson, GateReceipt } from '@linkgate/gate/web';
import type { FacilitatorClient } from '@x402/core/server';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createGateway, type GatewayConfig } from '../src/app';
import { personaDoors } from '../src/door';
import { MAX_ANSWER_CHARS, MAX_REQUEST_BYTES, mountMcpDoor } from '../src/mcpdoor';
import { NETWORK } from '../src/pay';
import { FileReceipts } from '../src/receipts';

const USER = '3c000ac7-9ca4-493c-8d8e-89cdc5d45b60';
const ORIGIN = 'https://agents.example.com';
const DOOR = `${ORIGIN}/mcp/${USER}`;
const GATE_KEY = 'test-gate-key';
const GOOD_TOKEN = 'pd_peer_good';
const PEER = { id: '0b7a3c6e-2d5f-4f7a-9c1e-6b1d2e3f4a5b', name: 'Sam’s agent' };

interface ApiOptions {
    rule?: Record<string, unknown>;
    price?: string | null;
    answer?: () => Response;
}

/** The persona API as the gateway sees it: the owner's door rule, a peer check, a price and the persona's A2A endpoint. */
function fakeApi(options: ApiOptions = {}) {
    const seen: { path: string; headers: Headers; body: string }[] = [];
    const send: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const body = typeof init?.body === 'string' ? init.body : init?.body instanceof ArrayBuffer ? new TextDecoder().decode(init.body) : '';
        seen.push({ path: url.pathname, headers: new Headers(init?.headers), body });
        if (url.pathname.endsWith('/door/reach')) return Response.json(options.rule ?? { level: null });
        if (url.pathname.endsWith('/a2a/peer')) {
            const { token } = JSON.parse(body) as { token: string };
            return token === GOOD_TOKEN ? Response.json(PEER) : Response.json({ detail: 'no such peer' }, { status: 404 });
        }
        if (url.pathname.endsWith('/price')) return Response.json({ micro_ccd: options.price ?? null, pay_to: OWNER });
        if (options.answer !== undefined) return options.answer();
        return Response.json({
            jsonrpc: '2.0',
            id: 1,
            result: {
                kind: 'task',
                id: 'task-1',
                contextId: 'thread-1',
                status: { state: 'completed', message: { kind: 'message', role: 'agent', parts: [{ kind: 'text', text: 'Free on Tuesday afternoon.' }] } },
                artifacts: [{ artifactId: 'a1', name: 'reply', parts: [{ kind: 'text', text: 'Free on Tuesday afternoon.' }] }],
            },
        });
    };
    const to = (ending: string) => seen.filter((call) => call.path.endsWith(ending));
    return { send, to };
}

/** A facilitator that would accept any payment. This door must never ask it. */
function facilitator() {
    const asked = { verify: 0 };
    const client: FacilitatorClient = {
        verify: async () => {
            asked.verify += 1;
            return { isValid: true, payer: OWNER };
        },
        settle: async () => ({ success: true, transaction: 'tx', network: NETWORK, payer: OWNER }),
        getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK }], extensions: [], signers: {} }),
    };
    return { client, asked };
}

function gateway(api = fakeApi(), overrides: Partial<GatewayConfig> = {}) {
    const written: GateReceipt[] = [];
    const app = createGateway({
        upstream: 'http://persona.internal:8000',
        gateKey: GATE_KEY,
        publicOrigins: [ORIGIN],
        gate: {
            network: 'testnet',
            reader: new FakeRegistry(),
            now: NOW,
            receipts: { write: async (receipt) => void written.push(receipt) },
            door: personaDoors({ upstream: 'http://persona.internal:8000', gateKey: GATE_KEY, fetch: api.send }),
        },
        open: { peers: true, publicPerMinute: 2 },
        fetch: api.send,
        ...overrides,
    });
    return { app, api, written };
}

const ASK = (message = 'When is Alex free?', extra: Record<string, unknown> = {}) => ({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'ask', arguments: { message, ...extra } },
});

const post = (body: unknown, headers: Record<string, string> = {}, url = DOOR) =>
    new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) });

interface ToolAnswer {
    result: {
        content: { type: string; text: string }[];
        isError: boolean;
        structuredContent?: { answer: string; state: string; context_id: string | null; receiptHash?: string; prevHash?: string | null; verifyUrl?: string; trustLevel?: string };
    };
}

async function toolAnswer(response: Response): Promise<{ text: string; isError: boolean; structured: ToolAnswer['result']['structuredContent'] }> {
    expect(response.status).toBe(200);
    const { result } = (await response.json()) as ToolAnswer;
    return { text: result.content[0]?.text ?? '', isError: result.isError, structured: result.structuredContent };
}

describe('speaking MCP', () => {
    it('starts a session with nothing kept and lists one tool, without reaching the persona', async () => {
        const { app, api } = gateway();
        const started = await app.request(post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'n8n', version: '1' } } }));
        expect(started.headers.get('mcp-session-id')).toBeNull();
        expect(await started.json()).toMatchObject({ result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'playdeck-gate' } } });
        const older = await app.request(post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }));
        expect(await older.json()).toMatchObject({ result: { protocolVersion: '2025-06-18' } });

        expect((await app.request(post({ jsonrpc: '2.0', method: 'notifications/initialized' }))).status).toBe(202);
        const listed = (await (await app.request(post({ jsonrpc: '2.0', id: 2, method: 'tools/list' }))).json()) as { result: { tools: { name: string }[] } };
        expect(listed.result.tools.map((tool) => tool.name)).toEqual(['ask']);
        expect(api.to('/a2a/v1')).toHaveLength(0);
    });

    it('answers tools/call with no initialize before it, since it keeps no session', async () => {
        const { app } = gateway();
        const answer = await toolAnswer(await app.request(post(ASK())));
        expect(answer).toMatchObject({ text: 'Free on Tuesday afternoon.', isError: false, structured: { state: 'completed', context_id: 'thread-1' } });
    });

    it('turns away an unknown tool and an unknown method as protocol errors', async () => {
        const { app, api } = gateway();
        const unknown = (await (await app.request(post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'send_money', arguments: {} } }))).json()) as { error: { code: number } };
        expect(unknown.error.code).toBe(-32602);
        const method = (await (await app.request(post({ jsonrpc: '2.0', id: 4, method: 'resources/list' }))).json()) as { error: { code: number } };
        expect(method.error.code).toBe(-32601);
        expect(api.to('/a2a/v1')).toHaveLength(0);
    });

    it('offers no stream and no session to end, and refuses a version it does not speak', async () => {
        const { app } = gateway();
        expect((await app.request(DOOR, { method: 'GET' })).status).toBe(405);
        expect((await app.request(DOOR, { method: 'DELETE' })).status).toBe(405);
        expect((await app.request(post(ASK(), { 'MCP-Protocol-Version': '1999-01-01' }))).status).toBe(400);
        expect((await app.request(post(ASK(), { 'MCP-Protocol-Version': '2025-11-25' }))).status).toBe(200);
    });

    it('refuses a web page on another origin, and takes clients that send no origin or the gate’s own', async () => {
        const { app, api } = gateway();
        expect((await app.request(post(ASK(), { Origin: 'https://evil.example' }))).status).toBe(403);
        expect(api.to('/a2a/v1')).toHaveLength(0);
        expect((await app.request(post(ASK(), { Origin: ORIGIN }))).status).toBe(200);
    });

    it('checks the arguments before anything is passed on', async () => {
        const { app, api } = gateway();
        expect((await toolAnswer(await app.request(post(ASK(''))))).isError).toBe(true);
        expect((await toolAnswer(await app.request(post(ASK('x'.repeat(4001)))))).isError).toBe(true);
        expect((await toolAnswer(await app.request(post(ASK('hi', { context_id: 'bad id with spaces' }))))).isError).toBe(true);
        expect(api.to('/a2a/v1')).toHaveLength(0);
    });
});

describe('the address', () => {
    it('is the id in small letters, written plainly: capitals and percent-escapes are not found', async () => {
        const { app, api, written } = gateway();
        for (const url of [`${ORIGIN}/mcp/${USER.toUpperCase()}`, `${ORIGIN}/mcp/%33${USER.slice(1)}`, `${ORIGIN}/mcp/not-a-user`]) {
            expect((await app.request(post(ASK(), {}, url))).status).toBe(404);
        }
        expect(api.to('/a2a/v1')).toHaveLength(0);
        expect(written).toHaveLength(0);
    });

    it('refuses a body larger than a question before reading it', async () => {
        const { app, api } = gateway();
        const response = await app.request(post(ASK('x'.repeat(MAX_REQUEST_BYTES))));
        expect(response.status).toBe(413);
        expect(api.to('/a2a/v1')).toHaveLength(0);
    });
});

describe('each lane, as a direct A2A call gets it', () => {
    it('carries a public caller’s question as one A2A message, marked public, and writes the receipt under this address', async () => {
        const { app, api, written } = gateway();
        await app.request(post(ASK('When is Alex free?', { context_id: 'thread-1' }), { 'cf-connecting-ip': '203.0.113.7' }));
        const [delivered] = api.to('/a2a/v1');
        expect(delivered?.path).toBe(`/api/persona/${USER}/a2a/v1`);
        expect(delivered?.headers.get('X-Caller-Lane')).toBe('public');
        expect(delivered?.headers.get('X-Gate-Key')).toBe(GATE_KEY);
        expect(JSON.parse(delivered?.body ?? '{}')).toMatchObject({
            method: 'message/send',
            params: { message: { role: 'user', contextId: 'thread-1', parts: [{ kind: 'text', text: 'When is Alex free?' }] } },
        });
        expect(written).toMatchObject([{ allowed: true, level: 'public', path: `/mcp/${USER}` }]);
    });

    it('lets a known agent in with its owner-issued token, and does not hand the token on', async () => {
        const { app, api, written } = gateway();
        expect((await toolAnswer(await app.request(post(ASK(), { Authorization: `Bearer ${GOOD_TOKEN}` })))).isError).toBe(false);
        const [delivered] = api.to('/a2a/v1');
        expect(delivered?.headers.get('X-Caller-Lane')).toBe('peer');
        expect(delivered?.headers.get('X-Verified-Peer-Id')).toBe(PEER.id);
        expect(delivered?.headers.get('Authorization')).toBeNull();
        expect(written).toMatchObject([{ allowed: true, level: 'peer', peer: PEER.id }]);
    });

    it('tells a caller with a token nobody holds why, as a tool result, and passes nothing on', async () => {
        const { app, api, written } = gateway();
        const answer = await toolAnswer(await app.request(post(ASK(), { Authorization: 'Bearer pd_peer_revoked' })));
        expect(answer.isError).toBe(true);
        expect(answer.text).toContain('not one this Playdeck’s owner issued');
        expect(api.to('/a2a/v1')).toHaveLength(0);
        expect(written).toMatchObject([{ allowed: false, error: 'bad_peer_token' }]);
    });

    it('checks a signed request over the address and bytes it was signed for, and names the verified agent', async () => {
        const { app, api, written } = gateway();
        const answer = await toolAnswer(await app.request(await ethCall({ url: DOOR, body: JSON.stringify(ASK()) })));
        expect(answer.isError).toBe(false);
        const [delivered] = api.to('/a2a/v1');
        expect(delivered?.headers.get('X-Caller-Lane')).toBe('verified');
        expect(delivered?.headers.get('X-Verified-Agent-Badge')).toBe(ETH_BADGE);
        expect(written).toMatchObject([{ allowed: true, badge: ETH_BADGE, path: `/mcp/${USER}` }]);
    });

    it('counts a public caller per address, and says when to ask again', async () => {
        const { app, written } = gateway();
        const from = () => post(ASK(), { 'cf-connecting-ip': '203.0.113.7' });
        await app.request(from());
        await app.request(from());
        const limited = await toolAnswer(await app.request(from()));
        expect(limited.isError).toBe(true);
        expect(limited.text).toMatch(/Too many questions.*Try again in \d+ seconds\./);
        expect(written.map((line) => line.allowed)).toEqual([true, true, false]);
    });
});

describe('an agent an Agent ID holder stands behind', () => {
    // As in agentid-app.test.ts: a ledger on BNB Chain that knows one key, and a request signed with it and no badge.
    const KEY = ETH_ACCOUNT.address.toLowerCase();
    const PERSON: AgentIdPerson = {
        owner: '0x1111111111111111111111111111111111111111',
        key: KEY,
        chain: 'eip155:56',
        ledger: '0x00000000000000000000000000000000000000aa',
        credential: 'agent-id',
    };
    const knows: AgentIdLookup = async (key) => (key === KEY ? PERSON : null);
    const unbadged = () => ethCall({ url: DOOR, body: JSON.stringify(ASK()), badge: null });
    const withLedger = (api = fakeApi(), overrides: Partial<GatewayConfig> = {}) => gateway(api, { open: { peers: true, publicPerMinute: 2, agentId: knows }, ...overrides });

    it('reaches a free Playdeck named as the ledger named it', async () => {
        const { app, api, written } = withLedger();
        expect((await toolAnswer(await app.request(await unbadged()))).isError).toBe(false);
        const [delivered] = api.to('/a2a/v1');
        expect(delivered?.headers.get('X-Caller-Lane')).toBe('agent-id');
        expect(delivered?.headers.get('X-Agent-Id-Owner')).toBe(PERSON.owner);
        expect(delivered?.headers.get('X-Agent-Id-Key')).toBe(`eip155:56:${KEY}`);
        expect(delivered?.headers.get('X-Verified-Agent-Badge')).toBeNull();
        expect(written).toMatchObject([{ allowed: true, level: 'agent-id', path: `/mcp/${USER}` }]);
    });

    it('is turned away by a priced Playdeck in the gate’s words, as a tool result, never charged', async () => {
        const paying = facilitator();
        const { app, api, written } = withLedger(fakeApi({ price: '20000' }), { payments: { facilitator: paying.client } });
        const answer = await toolAnswer(await app.request(await unbadged()));
        expect(answer.isError).toBe(true);
        expect(answer.text).toBe('This Playdeck asks a price. Paid calls are taken from agents with a badge on Concordium.');
        expect(api.to('/a2a/v1')).toHaveLength(0);
        expect(paying.asked.verify).toBe(0);
        expect(written).toMatchObject([{ allowed: false, error: 'payment_required', level: 'agent-id' }]);
    });
});

describe('the owner’s door rule', () => {
    it('turns a public caller away at "verified owners only", in the gate’s own words, with a refused receipt', async () => {
        const { app, api, written } = gateway(fakeApi({ rule: { level: 'verified' } }));
        const answer = await toolAnswer(await app.request(post(ASK())));
        expect(answer.isError).toBe(true);
        expect(answer.text).toContain('This door is for agents with a verified owner on Concordium.');
        expect(api.to('/a2a/v1')).toHaveLength(0);
        expect(written).toMatchObject([{ allowed: false, door: { level: 'verified' } }]);
    });

    it('lets the verified agent in at the same rule', async () => {
        const { app, api } = gateway(fakeApi({ rule: { level: 'verified' } }));
        expect((await toolAnswer(await app.request(await ethCall({ url: DOOR, body: JSON.stringify(ASK()) })))).isError).toBe(false);
        expect(api.to('/a2a/v1')).toHaveLength(1);
    });
});

describe('a persona with a price', () => {
    it('refuses a verified caller in words, since this door cannot carry a payment, and never asks the facilitator', async () => {
        const paying = facilitator();
        const { app, api, written } = gateway(fakeApi({ price: '20000' }), { payments: { facilitator: paying.client } });
        const answer = await toolAnswer(await app.request(await ethCall({ url: DOOR, body: JSON.stringify(ASK()) })));
        expect(answer.isError).toBe(true);
        expect(answer.text).toContain('This door cannot take a payment');
        expect(answer.text).toContain(`${ORIGIN}/api/persona/${USER}/a2a/v1`);
        expect(paying.asked.verify).toBe(0);
        expect(api.to('/a2a/v1')).toHaveLength(0);
        expect(written).toMatchObject([{ allowed: false, error: 'payment_required', badge: ETH_BADGE }]);
    });

    it('answers an open-lane caller free, as the A2A door does: open lanes are never charged', async () => {
        const paying = facilitator();
        const { app } = gateway(fakeApi({ price: '20000' }), { payments: { facilitator: paying.client } });
        expect((await toolAnswer(await app.request(post(ASK())))).isError).toBe(false);
        expect(paying.asked.verify).toBe(0);
    });
});

describe('the answer', () => {
    it('is cut to a stated size', async () => {
        const long = 'y'.repeat(MAX_ANSWER_CHARS + 500);
        const { app } = gateway(fakeApi({ answer: () => Response.json({ jsonrpc: '2.0', id: 1, result: { kind: 'task', status: { state: 'completed' }, artifacts: [{ parts: [{ kind: 'text', text: long }] }] } }) }));
        const answer = await toolAnswer(await app.request(post(ASK())));
        expect(answer.text.startsWith('y'.repeat(MAX_ANSWER_CHARS))).toBe(true);
        expect(answer.text).toContain(`[cut to ${MAX_ANSWER_CHARS} characters]`);
    });

    it('is not passed on when it is larger than the gate reads', async () => {
        const { app } = gateway(fakeApi({ answer: () => new Response('z'.repeat(2_000_000), { headers: { 'Content-Type': 'application/json' } }) }));
        const answer = await toolAnswer(await app.request(post(ASK())));
        expect(answer).toMatchObject({ isError: true, text: 'This Playdeck’s answer was larger than the gate passes on.' });
    });

    const RECEIPT_URI = 'https://www.playdeck.co/a2a/extensions/receipt/v1';
    const RECEIPT = { trustLevel: 'public', receiptHash: '5b09431119197c8b898c836248cbc3afd9a334180021c9cbc90e0fb438bf3c97', prevHash: 'f'.repeat(64), verifyUrl: `https://app.example/verify/${USER}` };
    const task = (state: string, text: string, receipt: unknown = RECEIPT) => () =>
        Response.json({
            jsonrpc: '2.0',
            id: 1,
            result: {
                kind: 'task',
                id: 'task-1',
                contextId: 'thread-1',
                status: { state, message: { kind: 'message', role: 'agent', parts: [{ kind: 'text', text }], metadata: { [RECEIPT_URI]: receipt } } },
                ...(state === 'completed' ? { artifacts: [{ artifactId: 'a1', name: 'reply', parts: [{ kind: 'text', text }] }] } : {}),
                metadata: { [RECEIPT_URI]: receipt },
            },
        });

    it('carries the Playdeck’s receipt with its answer, and one line saying where to check it', async () => {
        const { app } = gateway(fakeApi({ answer: task('completed', 'Free on Tuesday afternoon.') }));
        const answer = await toolAnswer(await app.request(post(ASK())));
        expect(answer.isError).toBe(false);
        expect(answer.text).toBe(`Free on Tuesday afternoon.\nReceipt 5b094311… Check it at https://app.example/verify/${USER}`);
        expect(answer.structured).toEqual({ answer: 'Free on Tuesday afternoon.', state: 'completed', context_id: 'thread-1', ...RECEIPT });
    });

    it('carries the receipt of a refusal the Playdeck itself gave', async () => {
        const { app } = gateway(fakeApi({ answer: task('rejected', 'This persona is not taking questions from agents it does not know.') }));
        const answer = await toolAnswer(await app.request(post(ASK())));
        expect(answer.isError).toBe(true);
        expect(answer.text).toBe(`This persona is not taking questions from agents it does not know.\nReceipt 5b094311… Check it at https://app.example/verify/${USER}`);
        expect(answer.structured).toMatchObject({ state: 'rejected', receiptHash: RECEIPT.receiptHash, trustLevel: 'public' });
    });

    it('passes on no receipt that is not well formed', async () => {
        for (const receipt of [{ ...RECEIPT, receiptHash: 'not-a-hash' }, { ...RECEIPT, verifyUrl: 'http://app.example/verify' }, 'a string', null]) {
            const { app } = gateway(fakeApi({ answer: task('completed', 'Free.', receipt) }));
            const answer = await toolAnswer(await app.request(post(ASK())));
            expect(answer.text).toBe('Free.');
            expect(answer.structured).toEqual({ answer: 'Free.', state: 'completed', context_id: 'thread-1' });
        }
    });

    it('says nothing of a receipt when the gate turned the caller away before any call', async () => {
        const { app } = gateway(fakeApi({ rule: { level: 'verified' }, answer: task('completed', 'never sent') }));
        const answer = await toolAnswer(await app.request(post(ASK())));
        expect(answer.isError).toBe(true);
        expect(answer.text).not.toContain('Receipt');
        expect(answer.structured).toBeUndefined();
    });

    it('carries the persona’s own refusal as an error result', async () => {
        const { app } = gateway(fakeApi({ answer: () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'A message may be at most 4000 characters.' } }) }));
        expect(await toolAnswer(await app.request(post(ASK())))).toMatchObject({ isError: true, text: 'A message may be at most 4000 characters.' });
    });
});

describe('the owner’s call list', () => {
    it('shows a call through this door beside the A2A ones, allowed and refused', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'mcpdoor-'));
        const files = { file: join(folder, 'receipts.jsonl'), anchorsFile: join(folder, 'receipts-anchors.jsonl') };
        const api = fakeApi();
        const { app } = gateway(api, {
            receipts: files,
            gate: { network: 'testnet', reader: new FakeRegistry(), now: NOW, receipts: await FileReceipts.open(files.file), door: personaDoors({ upstream: 'http://persona.internal:8000', gateKey: GATE_KEY, fetch: api.send }) },
        });
        await app.request(post(ASK()));
        await app.request(post(ASK(), { Authorization: 'Bearer pd_peer_revoked' }));
        const listed = await app.request(`${ORIGIN}/internal/calls/${USER}`, { headers: { 'X-Gate-Key': GATE_KEY } });
        const { calls } = (await listed.json()) as { calls: { allowed: boolean; level: string | null; error: string | null }[] };
        expect(calls.map((call) => [call.allowed, call.level, call.error])).toEqual([
            [false, 'peer', 'bad_peer_token'],
            [true, 'public', null],
        ]);
    });
});

describe('a persona that does not answer in time', () => {
    it('is reported as a tool error', async () => {
        const app = new Hono();
        mountMcpDoor(app, {
            pass: (_c, call) =>
                new Promise((resolve) => call.signal?.addEventListener('abort', () => resolve(Response.json({ error: 'persona_unreachable' }, { status: 502 })))),
            asCalled: (c) => new URL(c.req.url),
            allowedOrigins: [],
            answerTimeoutMs: 20,
        });
        expect(await toolAnswer(await app.request(post(ASK())))).toMatchObject({ isError: true, text: 'This Playdeck did not answer in time.' });
    });
});
