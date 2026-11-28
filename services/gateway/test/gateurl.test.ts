import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { agent, ethCall, FakeRegistry, NOW } from '@linkgate/gate/testing';
import type { GateReceipt } from '@linkgate/gate/web';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { GATE_SECRET_HEADER, gatedCard, headersToTarget, mountGateUrls, targetFor, VERIFIED_OWNER_STEP, type GateRecord } from '../src/gateurl';
import { FileReceipts } from '../src/receipts';
import { isPublicAddress, parseTarget, publicAddressOf, sendToTarget, TargetError, type TargetLimits } from '../src/target';
import { startTarget, testCertificate, type Seen, type TargetHandler } from './fixtures/tls-target';

const GATE_KEY = 'test-gate-key';
const ORIGIN = 'https://gate.example.com';
const SECRET = 'pd_gate_secret_for_tests';
const RPC = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'hi' }] } } });

const tls = testCertificate();
const toLocal: TargetLimits = { resolve: async () => [{ address: '127.0.0.1', family: 4 }], ca: tls.cert, allowAddress: (address) => address === '127.0.0.1' };

let handler: TargetHandler = (_seen, response) => response.end();
let target: Awaited<ReturnType<typeof startTarget>>;
beforeAll(async () => {
    target = await startTarget(tls, (seen, response) => handler(seen, response));
});
afterAll(() => target.close());

const answerJson = (status: number, body: unknown, headers: Record<string, string> = {}): TargetHandler => (_seen, response) => {
    response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    response.end(JSON.stringify(body));
};

function record(slug: string, overrides: Record<string, unknown> = {}) {
    return { id: `id-${slug}`, slug, name: 'Hermes', kind: 'a2a', target_url: `${target.origin}/a2a`, card_url: `${target.origin}/.well-known/agent-card.json`, access: 'verified', public_per_minute: 2, secret: SECRET, ...overrides };
}

/** A gateway with only the gate URL routes, an API that knows the given gates, and receipts kept in memory. */
async function gateway(gates: Record<string, Record<string, unknown>>, options: { apiDown?: boolean; registry?: FakeRegistry; limits?: TargetLimits; docsUrl?: string } = {}) {
    const written: GateReceipt[] = [];
    const receiptsFile = join(await mkdtemp(join(tmpdir(), 'gate-url-')), 'receipts.jsonl');
    const file = await FileReceipts.open(receiptsFile);
    const app = new Hono();
    const asked: string[] = [];
    mountGateUrls(app, {
        upstream: 'http://persona.internal:8000',
        gateKey: GATE_KEY,
        gate: {
            network: 'testnet',
            reader: options.registry ?? new FakeRegistry(),
            now: NOW,
            ...(options.docsUrl === undefined ? {} : { docsUrl: options.docsUrl }),
            receipts: {
                write: async (receipt) => {
                    written.push(receipt);
                    await file.write(receipt);
                },
            },
        },
        asCalled: (c) => new URL(c.req.url),
        callerOf: () => '203.0.113.9',
        receiptsFile,
        fetch: async (input, init) => {
            const url = new URL(String(input));
            asked.push(`${url.pathname} ${new Headers(init?.headers).get('X-Gate-Key')}`);
            if (options.apiDown) return new Response('no', { status: 500 });
            const slug = url.pathname.split('/').at(-1) ?? '';
            const gate = gates[slug];
            return gate === undefined ? Response.json({ detail: 'No such gate.' }, { status: 404 }) : Response.json(gate);
        },
        target: options.limits ?? toLocal,
    });
    return { app, written, asked };
}

const SLUG = 'abcdefgh23';
const unsigned = (path = '/rpc', init: RequestInit = { method: 'POST', body: RPC, headers: { 'Content-Type': 'application/json' } }) => new Request(`${ORIGIN}/g/${SLUG}${path}`, init);

describe('which addresses a gate sends to', () => {
    it('takes public addresses only', () => {
        for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00:ec2::254', '::ffff:10.0.0.1', '::ffff:a00:1', '2002:a00:1::1', '224.0.0.1', '203.0.113.5', 'not an address']) {
            expect(isPublicAddress(address), address).toBe(false);
        }
        for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700::1111', '::ffff:808:808']) expect(isPublicAddress(address), address).toBe(true);
    });

    it('refuses an address that is not https, carries a password, or has a query', () => {
        const code = (text: string) => {
            try {
                parseTarget(text);
                return 'taken';
            } catch (cause) {
                return cause instanceof TargetError ? cause.code : 'other';
            }
        };
        expect(code('http://agent.example.com/a2a')).toBe('not_https');
        expect(code('https://user:pw@agent.example.com/')).toBe('bad_address');
        expect(code('https://agent.example.com/a2a?key=1')).toBe('bad_address');
        expect(code('nonsense')).toBe('bad_address');
        expect(code('https://agent.example.com/a2a')).toBe('taken');
    });

    it('refuses a name with any private address among its answers, and the metadata address written out', async () => {
        const mixed = async () => [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }];
        await expect(publicAddressOf('agent.example.com', mixed)).rejects.toMatchObject({ code: 'blocked_address' });
        await expect(publicAddressOf('169.254.169.254')).rejects.toMatchObject({ code: 'blocked_address' });
        await expect(publicAddressOf('[::1]')).rejects.toMatchObject({ code: 'blocked_address' });
        await expect(publicAddressOf('nowhere.example', async () => [])).rejects.toMatchObject({ code: 'unresolvable' });
        await expect(publicAddressOf('agent.example.com', async () => [{ address: '8.8.8.8', family: 4 }])).resolves.toEqual({ address: '8.8.8.8', family: 4 });
    });

    it('refuses a plain http address even when asked directly', async () => {
        await expect(sendToTarget({ url: new URL('http://target.test/'), method: 'GET', headers: new Headers(), body: null }, toLocal)).rejects.toMatchObject({ code: 'not_https' });
    });

    it('connects to the address it checked, not to a second answer', async () => {
        let lookups = 0;
        handler = answerJson(200, { ok: true });
        // A name that answers public first and private after would get through a check made apart from the connection.
        const rebinding: TargetLimits = {
            ...toLocal,
            resolve: async () => {
                lookups += 1;
                return [{ address: '127.0.0.1', family: 4 }];
            },
        };
        const answer = await sendToTarget({ url: new URL(`${target.origin}/`), method: 'GET', headers: new Headers(), body: null }, rebinding);
        expect(answer.status).toBe(200);
        expect(lookups).toBe(1);
    });

    it('does not follow a redirect', async () => {
        handler = (_seen, response) => {
            response.writeHead(302, { Location: 'https://169.254.169.254/latest/meta-data/' });
            response.end();
        };
        await expect(sendToTarget({ url: new URL(`${target.origin}/`), method: 'GET', headers: new Headers(), body: null }, toLocal)).rejects.toMatchObject({ code: 'redirected' });
    });

    it('stops waiting for a target that does not answer', async () => {
        handler = () => undefined;
        await expect(sendToTarget({ url: new URL(`${target.origin}/`), method: 'GET', headers: new Headers(), body: null }, { ...toLocal, headersTimeoutMs: 100 })).rejects.toMatchObject({ code: 'timeout' });
    });

    it('cuts off an answer larger than the cap as it streams', async () => {
        handler = (_seen, response) => {
            response.writeHead(200, { 'Content-Type': 'text/plain' });
            response.end('x'.repeat(4096));
        };
        const answer = await sendToTarget({ url: new URL(`${target.origin}/`), method: 'GET', headers: new Headers(), body: null }, { ...toLocal, maxResponseBytes: 1024 });
        await expect(answer.text()).rejects.toThrow();
    });

    it('streams an answer through before the target has finished it', async () => {
        let finish = (): void => undefined;
        handler = (_seen, response) => {
            response.writeHead(200, { 'Content-Type': 'text/event-stream' });
            response.write('data: first\n\n');
            finish = () => response.end('data: last\n\n');
        };
        const answer = await sendToTarget({ url: new URL(`${target.origin}/`), method: 'GET', headers: new Headers(), body: null }, toLocal);
        const reader = answer.body?.getReader();
        const first = await reader?.read();
        expect(new TextDecoder().decode(first?.value)).toBe('data: first\n\n');
        finish();
        const rest = await reader?.read();
        expect(new TextDecoder().decode(rest?.value)).toBe('data: last\n\n');
    });
});

describe('what a gate sends on and what it keeps back', () => {
    it('keeps back the caller proof, our key, cookies and hop-by-hop headers', () => {
        const sent = headersToTarget(
            new Headers({
                Authorization: 'Bearer pd_peer_x',
                Signature: 'sig',
                'Signature-Input': 'input',
                'Content-Digest': 'sha-256=:x:',
                'Agent-Badge': 'badge',
                'X-Gate-Key': GATE_KEY,
                Cookie: 'session=1',
                Connection: 'keep-alive, X-Secret-Hop',
                'X-Secret-Hop': 'hop',
                'X-Forwarded-For': '1.2.3.4',
                'CF-Connecting-IP': '1.2.3.4',
                'Playdeck-Gate-Secret': 'forged',
                'Playdeck-Gate-Agent-Badge': 'forged',
                'Mcp-Session-Id': 'session-7',
                'Content-Type': 'application/json',
            })
        );
        expect([...sent.keys()].sort()).toEqual(['accept-encoding', 'content-type', 'mcp-session-id']);
        expect(sent.get('accept-encoding')).toBe('identity');
    });

    it('stays inside the path the owner chose', () => {
        const base = new URL('https://agent.example.com/mcp');
        expect(targetFor(base, '', '')?.href).toBe('https://agent.example.com/mcp');
        expect(targetFor(base, '/tools/list', '?a=1')?.href).toBe('https://agent.example.com/mcp/tools/list?a=1');
        expect(targetFor(base, '/../admin', '')).toBeNull();
        expect(targetFor(base, '/%2e%2E/admin', '')).toBeNull();
        expect(targetFor(base, '/./x', '')).toBeNull();
    });
});

describe('a gate that takes agents with a verified owner', () => {
    const gates = () => ({ [SLUG]: record(SLUG) });

    it('turns away a caller with no badge, says what is missing and the step that gets it, and keeps a receipt', async () => {
        const { app, written } = await gateway(gates());
        const before = target.seen.length;
        const response = await app.request(unsigned());
        expect(response.status).toBe(401);
        expect(response.headers.get('WWW-Authenticate')).toContain('AgentProof');
        const body = (await response.json()) as Record<string, unknown>;
        expect(body.error).toBe('agent_proof_required');
        expect(body.message).toMatch(/verified owner on Concordium/);
        expect(body.step).toBe(VERIFIED_OWNER_STEP);
        // No page is named on this gateway, so the caller is sent to none.
        expect(body).not.toHaveProperty('help');
        expect(body).not.toHaveProperty('docs');
        expect(target.seen.length).toBe(before);
        expect(written).toEqual([expect.objectContaining({ allowed: false, error: 'agent_proof_required', path: `/g/${SLUG}/rpc` })]);
    });

    it('names the help page in a refusal when the gateway has one', async () => {
        const { app } = await gateway(gates(), { docsUrl: 'https://docs.example.com/verified-owner' });
        const body = (await (await app.request(unsigned())).json()) as Record<string, unknown>;
        expect(body).toMatchObject({ step: VERIFIED_OWNER_STEP, help: 'https://docs.example.com/verified-owner', docs: 'https://docs.example.com/verified-owner' });
    });

    it('lets a verified caller through with the secret, and none of the caller proof', async () => {
        handler = answerJson(200, { jsonrpc: '2.0', id: 1, result: 'from Hermes' }, { 'Set-Cookie': 'a=1', 'X-Internal': 'yes' });
        const { app, written } = await gateway(gates());
        const signed = await ethCall({ url: `${ORIGIN}/g/${SLUG}/rpc`, body: RPC });
        const response = await app.request(signed);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ jsonrpc: '2.0', id: 1, result: 'from Hermes' });
        expect(response.headers.get('set-cookie')).toBeNull();
        expect(response.headers.get('x-internal')).toBeNull();

        const reached = target.seen.at(-1) as Seen;
        expect(reached.path).toBe('/a2a/rpc');
        expect(reached.body).toBe(RPC);
        expect(reached.headers[GATE_SECRET_HEADER.toLowerCase()]).toBe(SECRET);
        expect(reached.headers['playdeck-gate-lane']).toBe('verified');
        expect(reached.headers['playdeck-gate-agent-badge']).toBe(agent().badge);
        for (const kept of ['signature', 'signature-input', 'content-digest', 'agent-badge', 'x-gate-key', 'authorization']) expect(reached.headers[kept], kept).toBeUndefined();
        expect(written).toEqual([expect.objectContaining({ allowed: true, badge: agent().badge })]);
    });

    it('turns away a request whose signature does not hold', async () => {
        const { app, written } = await gateway(gates());
        const signed = await ethCall({ url: `${ORIGIN}/g/${SLUG}/rpc`, body: RPC });
        const forged = new Request(signed.url, { method: 'POST', headers: signed.headers, body: RPC.replace('hi', 'pay me') });
        const response = await app.request(forged);
        expect(response.status).toBe(401);
        const body = (await response.json()) as Record<string, unknown>;
        expect(body.step).toBe(VERIFIED_OWNER_STEP);
        expect(typeof body.message).toBe('string');
        expect(written.at(-1)).toMatchObject({ allowed: false });
    });

    it('turns away an agent its owner switched off', async () => {
        const registry = new FakeRegistry();
        registry.add(agent({ status: 'Revoked' }));
        const { app } = await gateway(gates(), { registry });
        const response = await app.request(await ethCall({ url: `${ORIGIN}/g/${SLUG}/rpc`, body: RPC }));
        expect(response.status).toBe(403);
        expect(((await response.json()) as Record<string, unknown>).message).toMatch(/switched off/);
    });

    it('passes the target errors through, and refuses its redirects', async () => {
        handler = answerJson(500, { error: 'hermes broke' });
        const { app } = await gateway(gates());
        const failed = await app.request(await ethCall({ url: `${ORIGIN}/g/${SLUG}/rpc`, body: RPC }));
        expect(failed.status).toBe(500);
        expect(await failed.json()).toEqual({ error: 'hermes broke' });

        handler = (_seen, response) => {
            response.writeHead(307, { Location: 'https://elsewhere.example/' });
            response.end();
        };
        const moved = await app.request(await ethCall({ url: `${ORIGIN}/g/${SLUG}/rpc`, body: RPC, created: NOW() / 1000 + 1 }));
        expect(moved.status).toBe(502);
        expect(moved.headers.get('location')).toBeNull();
        expect(((await moved.json()) as Record<string, unknown>).error).toBe('target_redirected');
    });

    it('refuses a target that resolves to a private address', async () => {
        const { app } = await gateway(gates(), { limits: { resolve: toLocal.resolve ?? (async () => []), ca: tls.cert } });
        const response = await app.request(await ethCall({ url: `${ORIGIN}/g/${SLUG}/rpc`, body: RPC }));
        expect(response.status).toBe(502);
        expect(((await response.json()) as Record<string, unknown>).error).toBe('target_blocked');
    });

    it('refuses a body larger than a gate takes, and a path that climbs out', async () => {
        const { app } = await gateway(gates());
        const big = await app.request(unsigned('/rpc', { method: 'POST', body: 'x'.repeat(1024 * 1024 + 1) }));
        expect(big.status).toBe(413);
        // The URL parser resolves dot segments before routing, so this one never reaches the gate at all.
        const before = target.seen.length;
        const climbing = await app.request(new Request(`${ORIGIN}/g/${SLUG}/%2e%2e/admin`, { method: 'GET' }));
        expect(climbing.status).toBe(404);
        expect(target.seen.length).toBe(before);
    });
});

describe('a gate open to the public with limits', () => {
    it('lets callers with nothing through, counted, and says so to the target', async () => {
        handler = answerJson(200, { ok: true });
        const { app, written } = await gateway({ [SLUG]: record(SLUG, { kind: 'web', access: 'public', public_per_minute: 2, card_url: null }) });
        expect((await app.request(unsigned('/report', { method: 'GET' }))).status).toBe(200);
        expect(target.seen.at(-1)?.headers['playdeck-gate-lane']).toBe('public');
        expect((await app.request(unsigned('/report', { method: 'GET' }))).status).toBe(200);
        const third = await app.request(unsigned('/report', { method: 'GET' }));
        expect(third.status).toBe(429);
        expect(written.map((line) => line.allowed)).toEqual([true, true, false]);
        expect(written[0]).toMatchObject({ level: 'public' });
    });
});

describe('looking a gate up', () => {
    it('answers 404 for a gate that does not exist or was switched off, with the gate key sent to the API', async () => {
        const { app, asked } = await gateway({});
        expect((await app.request(unsigned())).status).toBe(404);
        expect(asked).toEqual([`/api/gates/internal/${SLUG} ${GATE_KEY}`]);
        expect((await app.request(new Request(`${ORIGIN}/g/NOT_A_SLUG/rpc`))).status).toBe(404);
    });

    it('refuses, and lets nothing through, when the API cannot say', async () => {
        const { app } = await gateway({}, { apiDown: true });
        expect((await app.request(unsigned())).status).toBe(503);
    });
});

describe('the gated agent card', () => {
    const card = {
        name: 'Hermes',
        description: 'Answers questions.',
        url: 'https://ignored.example/old',
        supportedInterfaces: [
            { url: 'TARGET', protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
            { url: 'https://side-door.example/rest', protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' },
        ],
        signatures: [{ protected: 'x', signature: 'y' }],
    };

    it('points at the gate, drops other doors and the signatures, and says what a caller needs', async () => {
        const gate = record(SLUG);
        handler = answerJson(200, { ...card, supportedInterfaces: card.supportedInterfaces.map((entry) => ({ ...entry, url: entry.url === 'TARGET' ? gate.target_url : entry.url })) });
        const { app } = await gateway({ [SLUG]: gate });
        const response = await app.request(new Request(`${ORIGIN}/g/${SLUG}/.well-known/agent-card.json`));
        expect(response.status).toBe(200);
        expect(response.headers.get('access-control-allow-origin')).toBe('*');
        const served = (await response.json()) as Record<string, unknown>;
        expect(served.supportedInterfaces).toEqual([{ url: `${ORIGIN}/g/${SLUG}`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }]);
        expect(served.url).toBeUndefined();
        expect(served.signatures).toBeUndefined();
        expect(served.description).toMatch(/^This agent is behind a Playdeck gate\. Only agents with a verified owner on Concordium/);
        expect(target.seen.at(-1)?.headers[GATE_SECRET_HEADER.toLowerCase()]).toBe(SECRET);
    });

    it('rewrites a v0.3 card whose url is the target', () => {
        const gate: GateRecord = { id: 'g', slug: SLUG, name: 'Hermes', kind: 'a2a', target: new URL('https://agent.example.com/a2a'), card: null, access: 'public', publicPerMinute: 5, secret: SECRET };
        const served = gatedCard({ name: 'Hermes', url: 'https://agent.example.com/a2a', protocolVersion: '0.3.0' }, gate, `${ORIGIN}/g/${SLUG}`);
        expect(served.url).toBe(`${ORIGIN}/g/${SLUG}`);
        expect(served['x-playdeck-gate']).toEqual({ access: 'public', step: VERIFIED_OWNER_STEP, publicPerMinute: 5 });
        expect(served.description).not.toMatch(/https:/);
    });

    it('names a help page in the card only when the gateway has one', () => {
        const gate: GateRecord = { id: 'g', slug: SLUG, name: 'Hermes', kind: 'a2a', target: new URL('https://agent.example.com/a2a'), card: null, access: 'verified', publicPerMinute: 5, secret: SECRET };
        const served = gatedCard({ name: 'Hermes', url: 'https://agent.example.com/a2a' }, gate, `${ORIGIN}/g/${SLUG}`, 'https://docs.example.com/verified-owner');
        expect(served['x-playdeck-gate']).toEqual({ access: 'verified', step: VERIFIED_OWNER_STEP, help: 'https://docs.example.com/verified-owner' });
        expect(served.description).toContain(`${VERIFIED_OWNER_STEP} More: https://docs.example.com/verified-owner`);
    });
});

describe('the decisions at one gate, for its owner', () => {
    it('are given to the API only, and only for that gate', async () => {
        const { app } = await gateway({ [SLUG]: record(SLUG), other12345: record('other12345') });
        await app.request(unsigned());
        await app.request(new Request(`${ORIGIN}/g/other12345/rpc`, { method: 'POST', body: RPC }));
        expect((await app.request(new Request(`${ORIGIN}/internal/gates/${SLUG}/decisions`))).status).toBe(401);
        const response = await app.request(new Request(`${ORIGIN}/internal/gates/${SLUG}/decisions`, { headers: { 'X-Gate-Key': GATE_KEY } }));
        const { decisions } = (await response.json()) as { decisions: Record<string, unknown>[] };
        expect(decisions).toEqual([expect.objectContaining({ path: '/rpc', allowed: false, error: 'agent_proof_required' })]);
    });
});
