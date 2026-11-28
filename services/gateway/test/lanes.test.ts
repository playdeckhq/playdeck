import { createHash } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ETH_BADGE, ethCall, FakeRegistry, NOW, OWNER } from '@linkgate/gate/testing';
import type { GateReceipt } from '@linkgate/gate/web';
import type { FacilitatorClient } from '@x402/core/server';
import { describe, expect, it } from 'vitest';

import { createGateway, type GatewayConfig } from '../src/app';
import { NETWORK } from '../src/pay';
import { CHAIN_START, chainHolds, FileReceipts, hashReceipt, parseReceipts } from '../src/receipts';

const USER = '3c000ac7-9ca4-493c-8d8e-89cdc5d45b60';
const ORIGIN = 'https://agents.example.com';
const A2A = `${ORIGIN}/api/persona/${USER}/a2a/v1`;
const PUSH = `${ORIGIN}/api/persona/push/${USER}`;
const GATE_KEY = 'test-gate-key';
const RPC = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'hi' }] } } });
const GOOD_TOKEN = 'pd_peer_good';
const PEER = { id: '0b7a3c6e-2d5f-4f7a-9c1e-6b1d2e3f4a5b', name: 'Sam’s agent' };

/** The persona API as the gateway sees it: a peer check, a price to read, and the persona itself. */
function fakeApi(options: { peerCheck?: 'up' | 'down'; price?: string | null } = {}) {
    const seen: { path: string; headers: Headers; body: string }[] = [];
    const send: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const body = typeof init?.body === 'string' ? init.body : init?.body instanceof ArrayBuffer ? new TextDecoder().decode(init.body) : '';
        seen.push({ path: url.pathname, headers: new Headers(init?.headers), body });
        if (url.pathname.endsWith('/a2a/peer')) {
            if (options.peerCheck === 'down') return new Response('no', { status: 500 });
            const { token } = JSON.parse(body) as { token: string };
            return token === GOOD_TOKEN ? Response.json(PEER) : Response.json({ detail: 'no such peer' }, { status: 404 });
        }
        if (url.pathname.endsWith('/price')) return Response.json({ micro_ccd: options.price ?? null, pay_to: OWNER });
        return Response.json({ jsonrpc: '2.0', id: 1, result: 'from the persona' });
    };
    const to = (ending: string) => seen.filter((call) => call.path.endsWith(ending));
    return { send, to };
}

/** A facilitator that would accept any payment. It must never be asked for a lane caller. */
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

/** A gateway with both open lanes, unless `closed` is set. */
function gateway(overrides: Partial<GatewayConfig> = {}, api = fakeApi(), closed = false) {
    const written: GateReceipt[] = [];
    const app = createGateway({
        upstream: 'http://persona.internal:8000',
        gateKey: GATE_KEY,
        gate: { network: 'testnet', reader: new FakeRegistry(), now: NOW, receipts: { write: async (receipt) => void written.push(receipt) } },
        ...(closed ? {} : { open: { peers: true, publicPerMinute: 2 } }),
        fetch: api.send,
        ...overrides,
    });
    return { app, api, written };
}

const call = (headers: Record<string, string> = {}, url = A2A) => new Request(url, { method: 'POST', headers, body: RPC });

describe('a peer with a token its owner issued', () => {
    it('is let through and named to the API, with the token checked by the API', async () => {
        const { app, api, written } = gateway();
        const response = await app.request(call({ Authorization: `Bearer ${GOOD_TOKEN}` }));
        expect(response.status).toBe(200);

        const [check] = api.to('/a2a/peer');
        expect(check?.path).toBe(`/api/persona/${USER}/a2a/peer`);
        expect(check?.headers.get('X-Gate-Key')).toBe(GATE_KEY);
        const [delivered] = api.to('/a2a/v1');
        expect(delivered?.headers.get('X-Caller-Lane')).toBe('peer');
        expect(delivered?.headers.get('X-Verified-Peer-Id')).toBe(PEER.id);
        expect(decodeURIComponent(delivered?.headers.get('X-Verified-Peer-Name') ?? '')).toBe(PEER.name);
        // The token was for the gate. The API is not handed it as a sign-in.
        expect(delivered?.headers.get('Authorization')).toBeNull();
        expect(written).toMatchObject([{ allowed: true, level: 'peer', peer: PEER.id, badge: null }]);
    });

    it('is turned away with a token nobody holds', async () => {
        const { app, api, written } = gateway();
        const response = await app.request(call({ Authorization: 'Bearer pd_peer_revoked' }));
        expect(response.status).toBe(401);
        expect(((await response.json()) as { error: string }).error).toBe('bad_peer_token');
        expect(api.to('/a2a/v1')).toHaveLength(0);
        expect(written).toMatchObject([{ allowed: false, error: 'bad_peer_token', level: 'peer', peer: null }]);
    });

    it('is turned away, not let in, while the API cannot check tokens', async () => {
        const { app, api } = gateway({}, fakeApi({ peerCheck: 'down' }));
        expect((await app.request(call({ Authorization: `Bearer ${GOOD_TOKEN}` }))).status).toBe(503);
        expect(api.to('/a2a/v1')).toHaveLength(0);
    });

    it('cannot pass for the gateway or for a verified agent', async () => {
        const { app, api } = gateway();
        await app.request(call({ Authorization: `Bearer ${GOOD_TOKEN}`, 'X-Caller-Lane': 'verified', 'X-Verified-Agent-Badge': ETH_BADGE, 'X-Gate-Key': 'guessed' }));
        const [delivered] = api.to('/a2a/v1');
        expect(delivered?.headers.get('X-Caller-Lane')).toBe('peer');
        expect(delivered?.headers.get('X-Verified-Agent-Badge')).toBeNull();
        expect(delivered?.headers.get('X-Gate-Key')).toBe(GATE_KEY);
    });
});

describe('a public caller with no credentials', () => {
    it('is let through, marked public, and counted per address', async () => {
        const { app, api, written } = gateway();
        const from = (address: string) => call({ 'cf-connecting-ip': address });
        expect((await app.request(from('203.0.113.7'))).status).toBe(200);
        expect((await app.request(from('203.0.113.7'))).status).toBe(200);
        const limited = await app.request(from('203.0.113.7'));
        expect(limited.status).toBe(429);
        expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
        expect((await app.request(from('198.51.100.1'))).status).toBe(200);

        expect(api.to('/a2a/v1').map((seen) => seen.headers.get('X-Caller-Lane'))).toEqual(['public', 'public', 'public']);
        expect(written.map((line) => [line.allowed, line.level])).toEqual([
            [true, 'public'],
            [true, 'public'],
            [false, 'public'],
            [true, 'public'],
        ]);
    });

    it('counts by the address our own proxy added, not one the caller wrote', async () => {
        const { app } = gateway();
        const spoofing = (fake: string) => call({ 'X-Forwarded-For': `${fake}, 192.0.2.10` });
        expect((await app.request(spoofing('10.0.0.1'))).status).toBe(200);
        expect((await app.request(spoofing('10.0.0.2'))).status).toBe(200);
        expect((await app.request(spoofing('10.0.0.3'))).status).toBe(429);
    });

    it('is never charged, even by a persona with a price', async () => {
        const bank = facilitator();
        const { app, api } = gateway({ payments: { facilitator: bank.client } }, fakeApi({ price: '20000' }));
        expect((await app.request(call())).status).toBe(200);
        expect(api.to('/price')).toHaveLength(0);
        expect(bank.asked.verify).toBe(0);
    });

    it('does not reach the push route, which stays for badge callers only', async () => {
        const { app, api } = gateway();
        expect((await app.request(call({}, PUSH))).status).toBe(401);
        expect((await app.request(call({ Authorization: `Bearer ${GOOD_TOKEN}` }, PUSH))).status).toBe(401);
        expect(api.to(`/push/${USER}`)).toHaveLength(0);
    });

    it('is turned away as before on a gateway with no open lanes', async () => {
        const { app, api } = gateway({}, fakeApi(), true);
        expect((await app.request(call())).status).toBe(401);
        expect((await app.request(call({ Authorization: `Bearer ${GOOD_TOKEN}` }))).status).toBe(401);
        expect(api.to('/a2a/peer')).toHaveLength(0);
    });
});

describe('a caller with a badge', () => {
    it('takes the badge door, as before, and is named verified', async () => {
        const { app, api, written } = gateway();
        expect((await app.request(await ethCall({ url: A2A, body: RPC }))).status).toBe(200);
        const [delivered] = api.to('/a2a/v1');
        expect(delivered?.headers.get('X-Caller-Lane')).toBe('verified');
        expect(delivered?.headers.get('X-Verified-Agent-Badge')).toBe(ETH_BADGE);
        expect(written[0]).not.toHaveProperty('level');
    });

    it('cannot replay a signed request, and is counted against its owner across requests', async () => {
        const { app, api } = gateway({
            gate: { network: 'testnet', reader: new FakeRegistry(), now: NOW, limitPerOwner: { requests: 2, perSeconds: 60 }, receipts: { write: async () => undefined } },
        });
        const signed = await ethCall({ url: A2A, body: RPC });
        expect((await app.request(signed.clone())).status).toBe(200);
        const replayed = await app.request(signed);
        expect(replayed.status).toBe(401);
        expect(((await replayed.json()) as { error: string }).error).toBe('replay');

        expect((await app.request(await ethCall({ url: A2A, body: RPC }))).status).toBe(200);
        expect((await app.request(await ethCall({ url: A2A, body: RPC }))).status).toBe(429);
        expect(api.to('/a2a/v1')).toHaveLength(2);
    });
});

describe('the record of lane calls', () => {
    it('chains lane lines with badge lines, and hashes a badge line as it always was', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'gate-'));
        const files = { file: join(folder, 'receipts.jsonl'), anchorsFile: join(folder, 'receipts-anchors.jsonl') };
        const { app } = gateway({
            receipts: files,
            gate: { network: 'testnet', reader: new FakeRegistry(), now: NOW, receipts: await FileReceipts.open(files.file) },
        });
        await app.request(call({ Authorization: `Bearer ${GOOD_TOKEN}` }));
        await app.request(call({ 'cf-connecting-ip': '203.0.113.7' }));
        await app.request(await ethCall({ url: A2A, body: RPC }));

        const lines = parseReceipts(await readFile(files.file, 'utf8'));
        expect(chainHolds(lines)).toBe(true);

        const badgeLine: GateReceipt = { at: 'a', method: 'POST', path: '/p', allowed: true, error: null, badge: ETH_BADGE, ownerAccount: OWNER };
        // The hash as it was computed before there were lanes.
        const fields = [badgeLine.at, badgeLine.method, badgeLine.path, badgeLine.allowed, badgeLine.error, badgeLine.badge, badgeLine.ownerAccount];
        const before = createHash('sha256').update(CHAIN_START).update(JSON.stringify(fields)).digest('hex');
        expect(hashReceipt(CHAIN_START, badgeLine)).toBe(before);
        expect(hashReceipt(CHAIN_START, { ...badgeLine, level: 'public', peer: null })).not.toBe(hashReceipt(CHAIN_START, badgeLine));

        const response = await app.request(`${ORIGIN}/internal/calls/${USER}`, { headers: { 'X-Gate-Key': GATE_KEY } });
        const { calls } = (await response.json()) as { calls: { level: string | null; peer: string | null }[] };
        expect(calls.map((entry) => [entry.level, entry.peer])).toEqual([
            ['verified', null],
            ['public', null],
            ['peer', PEER.id],
        ]);
    });
});
