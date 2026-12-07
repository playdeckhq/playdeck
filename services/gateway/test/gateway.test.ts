import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ETH_BADGE, ethCall, FakeRegistry, NOW, OTHER_ETH_ACCOUNT, OWNER } from '@linkgate/gate/testing';
import type { GateReceipt } from '@linkgate/gate/web';
import { describe, expect, it } from 'vitest';

import { createGateway, type GatewayConfig } from '../src/app';
import { CHAIN_START, chainHolds, FileReceipts, hashReceipt, hashWitness, isWitness, parseReceipts, type ChainedReceipt } from '../src/receipts';

const USER = '3c000ac7-9ca4-493c-8d8e-89cdc5d45b60';
const ORIGIN = 'https://agents.example.com';
const A2A = `${ORIGIN}/api/persona/${USER}/a2a/v1`;
const GATE_KEY = 'test-gate-key';
const RPC = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tasks/get', params: { id: 'none' } });

/** A persona API that records what reaches it and answers with a fixed JSON-RPC result. */
function fakeApi() {
    const seen: { url: string; method: string; headers: Headers; body: string }[] = [];
    const send: typeof fetch = async (input, init) => {
        const body = init?.body === undefined || init.body === null ? '' : new TextDecoder().decode(init.body as ArrayBuffer);
        seen.push({ url: String(input), method: init?.method ?? 'GET', headers: new Headers(init?.headers), body });
        return Response.json({ jsonrpc: '2.0', id: 1, result: 'from the persona' }, { headers: { 'Set-Cookie': 'session=1' } });
    };
    return { seen, send };
}

function gateway(overrides: Partial<GatewayConfig> = {}) {
    const api = fakeApi();
    const app = createGateway({
        upstream: 'http://persona.internal:8000',
        gateKey: GATE_KEY,
        gate: { network: 'testnet', reader: new FakeRegistry(), now: NOW },
        fetch: api.send,
        ...overrides,
    });
    return { app, api };
}

describe('the gate in front of a persona', () => {
    it('turns an unsigned caller away and tells it what to bring', async () => {
        const { app, api } = gateway();
        const response = await app.request(A2A, { method: 'POST', body: RPC });
        expect(response.status).toBe(401);
        expect(response.headers.get('Agent-Proof-Required')).not.toBeNull();
        expect(api.seen).toHaveLength(0);
    });

    it('passes a verified agent on, with its identity and the gate key', async () => {
        const { app, api } = gateway();
        const response = await app.request(await ethCall({ url: A2A, body: RPC }));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ jsonrpc: '2.0', id: 1, result: 'from the persona' });

        expect(api.seen).toHaveLength(1);
        const [call] = api.seen;
        expect(call?.url).toBe(`http://persona.internal:8000/api/persona/${USER}/a2a/v1`);
        expect(call?.body).toBe(RPC);
        expect(call?.headers.get('X-Gate-Key')).toBe(GATE_KEY);
        expect(call?.headers.get('X-Verified-Agent-Badge')).toBe(ETH_BADGE);
        expect(call?.headers.get('X-Verified-Agent-Number')).toBe('1258');
        expect(call?.headers.get('X-Verified-Agent-Owner')).toBe(OWNER);
        expect(call?.headers.get('X-Verified-Agent-Key')?.toLowerCase()).toMatch(/^eip155:84532:0x[0-9a-f]{40}$/);
    });

    it('does not let a caller pass for the gateway or for another agent', async () => {
        const { app, api } = gateway();
        const signed = await ethCall({ url: A2A, body: RPC });
        const forged = new Request(signed, { headers: new Headers(signed.headers) });
        forged.headers.set('X-Gate-Key', 'guessed');
        forged.headers.set('X-Verified-Agent-Owner', 'someone-else');
        forged.headers.set('Cookie', 'session=stolen');
        await app.request(forged);
        const [call] = api.seen;
        expect(call?.headers.get('X-Gate-Key')).toBe(GATE_KEY);
        expect(call?.headers.get('X-Verified-Agent-Owner')).toBe(OWNER);
        expect(call?.headers.get('Cookie')).toBeNull();
    });

    it('hands a bearer token on for a push, and nowhere else', async () => {
        const { app, api } = gateway();
        const withToken = async (url: string): Promise<Request> => {
            const signed = await ethCall({ url, body: RPC });
            const request = new Request(signed, { headers: new Headers(signed.headers) });
            request.headers.set('Authorization', 'Bearer callback-token');
            return request;
        };
        await app.request(await withToken(`${ORIGIN}/api/persona/push/${USER}`));
        await app.request(await withToken(A2A));
        expect(api.seen.map((call) => call.headers.get('Authorization'))).toEqual(['Bearer callback-token', null]);
    });

    it('refuses a key that is not the key of the agent it names', async () => {
        const { app, api } = gateway();
        const response = await app.request(await ethCall({ url: A2A, body: RPC, account: OTHER_ETH_ACCOUNT }));
        expect(response.status).toBe(403);
        expect(((await response.json()) as { error: string }).error).toBe('key_mismatch');
        expect(api.seen).toHaveLength(0);
    });

    it('refuses everyone while the registry cannot be read', async () => {
        const reader = new FakeRegistry();
        reader.down = true;
        const { app, api } = gateway({ gate: { network: 'testnet', reader, now: NOW } });
        const response = await app.request(await ethCall({ url: A2A, body: RPC }));
        expect(response.status).toBe(503);
        expect(api.seen).toHaveLength(0);
    });

    it('checks the address the caller used when it sits behind a proxy', async () => {
        const { app, api } = gateway({ publicOrigins: [ORIGIN] });
        const signed = await ethCall({ url: A2A, body: RPC });
        // The proxy hands the request on under the gateway's own local address.
        const local = new Request(`http://127.0.0.1:8010/api/persona/${USER}/a2a/v1`, { method: 'POST', headers: signed.headers, body: RPC });
        expect((await app.request(local)).status).toBe(200);
        expect(api.seen).toHaveLength(1);
    });

    it('checks each of its names against the one the caller used', async () => {
        const oldOrigin = 'https://old-agents.example.net';
        const { app, api } = gateway({ publicOrigins: [ORIGIN, oldOrigin] });
        const path = `/api/persona/${USER}/a2a/v1`;
        // A proxy that ends TLS keeps the host and hands the request on over plain http.
        const behindProxy = (signed: Request, host: string): Request =>
            new Request(`http://${host}${path}`, { method: 'POST', headers: signed.headers, body: RPC });

        const toOld = await ethCall({ url: `${oldOrigin}${path}`, body: RPC });
        expect((await app.request(behindProxy(toOld, 'old-agents.example.net'))).status).toBe(200);
        const toNew = await ethCall({ url: A2A, body: RPC });
        expect((await app.request(behindProxy(toNew, 'agents.example.com'))).status).toBe(200);
        expect(api.seen).toHaveLength(2);

        // Signed for one name and delivered under the other: the signature does not cover this address.
        const crossed = await ethCall({ url: `${oldOrigin}${path}`, body: RPC });
        expect((await app.request(behindProxy(crossed, 'agents.example.com'))).status).not.toBe(200);
        expect(api.seen).toHaveLength(2);
    });

    it('checks the name a forwarder reports when it reaches the gateway under another of its names', async () => {
        const oldOrigin = 'https://old-agents.example.net';
        const { app, api } = gateway({ publicOrigins: [ORIGIN, oldOrigin] });
        const path = `/api/persona/${USER}/a2a/v1`;
        // The forwarder calls the gateway on its old name and says which name the caller used.
        const forwarded = (signed: Request, reportedHost: string): Request => {
            const headers = new Headers(signed.headers);
            headers.set('X-Forwarded-Host', reportedHost);
            return new Request(`${oldOrigin}${path}`, { method: 'POST', headers, body: RPC });
        };

        const toNew = await ethCall({ url: A2A, body: RPC });
        expect((await app.request(forwarded(toNew, 'agents.example.com'))).status).toBe(200);
        expect(api.seen).toHaveLength(1);

        // A reported name that is not one of the gateway's own cannot steer the check anywhere else.
        const toNewAgain = await ethCall({ url: A2A, body: RPC });
        expect((await app.request(forwarded(toNewAgain, 'evil.example.org'))).status).not.toBe(200);
        expect(api.seen).toHaveLength(1);
    });

    it('keeps the answer and drops headers the API did not mean for callers', async () => {
        const { app } = gateway();
        const response = await app.request(await ethCall({ url: A2A, body: RPC }));
        expect(response.headers.get('Content-Type')).toContain('application/json');
        expect(response.headers.get('Set-Cookie')).toBeNull();
    });
});

describe('what is reachable through the gateway', () => {
    it('serves Agent Cards to anyone, without the gate key', async () => {
        const { app, api } = gateway();
        const response = await app.request(`${ORIGIN}/api/concordium/${USER}/agent-card.json`);
        expect(response.status).toBe(200);
        expect(api.seen[0]?.url).toBe(`http://persona.internal:8000/api/concordium/${USER}/agent-card.json`);
        expect(api.seen[0]?.headers.get('X-Gate-Key')).toBeNull();
    });

    it('serves the persona card, its signing key and its registration file to anyone', async () => {
        for (const file of ['agent-card.json', 'jwks.json', 'agent-registration.json']) {
            const { app, api } = gateway();
            const response = await app.request(`${ORIGIN}/api/persona/${USER}/.well-known/${file}`);
            expect(response.status).toBe(200);
            expect(api.seen[0]?.url).toBe(`http://persona.internal:8000/api/persona/${USER}/.well-known/${file}`);
            expect(api.seen[0]?.headers.get('X-Gate-Key')).toBeNull();
        }
        const { app, api } = gateway();
        expect((await app.request(`${ORIGIN}/api/persona/not-a-user-id/.well-known/jwks.json`)).status).toBe(404);
        expect((await app.request(`${ORIGIN}/api/persona/${USER}/.well-known/secrets.json`)).status).toBe(404);
        expect(api.seen).toHaveLength(0);
    });

    it('reaches nothing else on the API', async () => {
        const { app, api } = gateway();
        for (const path of [`/api/persona/${USER}/status`, `/api/persona/${USER}`, '/api/chat/message', '/docs']) {
            expect((await app.request(`${ORIGIN}${path}`)).status).toBe(404);
        }
        expect((await app.request(await ethCall({ url: `${ORIGIN}/api/persona/not-a-user-id/a2a/v1`, body: RPC }))).status).toBe(404);
        expect(api.seen).toHaveLength(0);
    });

    it('takes a call for a persona only at its id as the app writes it', async () => {
        const { app, api } = gateway();
        // Capitals and percent-escapes name the same persona to the API, and would slip past rules kept by the id.
        for (const id of [USER.toUpperCase(), `%33${USER.slice(1)}`]) {
            const response = await app.request(await ethCall({ url: `${ORIGIN}/api/persona/${id}/a2a/v1`, body: RPC }));
            expect(response.status).toBe(404);
        }
        expect(api.seen).toHaveLength(0);
    });

    it('refuses a request that is too large before reading it', async () => {
        const { app, api } = gateway();
        const response = await app.request(A2A, { method: 'POST', headers: { 'Content-Length': '2000000' }, body: RPC });
        expect(response.status).toBe(413);
        expect(api.seen).toHaveLength(0);
    });

    it('says so when the persona cannot be reached', async () => {
        const { app } = gateway({
            fetch: async () => {
                throw new TypeError('connection refused');
            },
        });
        const response = await app.request(await ethCall({ url: A2A, body: RPC }));
        expect(response.status).toBe(502);
    });
});

describe('showing an owner who called their persona', () => {
    const OTHER_USER = 'c8990dba-ab46-43ea-b6df-b39012e4f131';

    async function withCalls() {
        const folder = await mkdtemp(join(tmpdir(), 'gate-'));
        const files = { file: join(folder, 'receipts.jsonl'), anchorsFile: join(folder, 'receipts-anchors.jsonl') };
        const { app } = gateway({ receipts: files, gate: { network: 'testnet', reader: new FakeRegistry(), now: NOW, receipts: await FileReceipts.open(files.file) } });
        await app.request(A2A, { method: 'POST', body: RPC });
        await app.request(await ethCall({ url: `${ORIGIN}/api/persona/${OTHER_USER}/a2a/v1`, body: RPC }));
        await app.request(await ethCall({ url: A2A, body: RPC }));
        return { app, files };
    }

    it('lists the calls to that persona only, newest first, with who was behind each', async () => {
        const { app } = await withCalls();
        const response = await app.request(`${ORIGIN}/internal/calls/${USER}`, { headers: { 'X-Gate-Key': GATE_KEY } });
        const { calls } = (await response.json()) as {
            calls: { allowed: boolean; ownerAccount: string | null; anchoredIn: string | null; hash: string; prev: string }[];
        };
        expect(calls.map((call) => call.allowed)).toEqual([true, false]);
        expect(calls[0]?.ownerAccount).toBe(OWNER);
        // Each call names the line before it in the whole record, which here is another persona's call.
        expect(calls[0]?.prev).not.toBe(calls[1]?.hash);
        expect(calls[1]?.prev).toBe('0'.repeat(64));
        expect(calls.every((call) => call.anchoredIn === null)).toBe(true);
    });

    it('says which anchor covers a call once there is one', async () => {
        const { app, files } = await withCalls();
        // An anchor made when the file held two receipts covers the first call to this persona and not the last.
        await writeFile(files.anchorsFile, `${JSON.stringify({ at: '2026-11-19T11:00:00.000Z', head: 'h', count: 2, transaction: 'tx-1' })}\n`);
        const response = await app.request(`${ORIGIN}/internal/calls/${USER}`, { headers: { 'X-Gate-Key': GATE_KEY } });
        const { calls } = (await response.json()) as { calls: { anchoredIn: string | null }[] };
        expect(calls.map((call) => call.anchoredIn)).toEqual([null, 'tx-1']);
    });

    it('is for the API only', async () => {
        const { app } = await withCalls();
        expect((await app.request(`${ORIGIN}/internal/calls/${USER}`)).status).toBe(401);
        expect((await app.request(`${ORIGIN}/internal/calls/${USER}`, { headers: { 'X-Gate-Key': 'guessed' } })).status).toBe(401);
        expect((await app.request(`${ORIGIN}/internal/calls/not-a-user`, { headers: { 'X-Gate-Key': GATE_KEY } })).status).toBe(404);
    });

    it('does not exist on a gateway that keeps no receipts', async () => {
        const { app } = gateway();
        expect((await app.request(`${ORIGIN}/internal/calls/${USER}`, { headers: { 'X-Gate-Key': GATE_KEY } })).status).toBe(404);
    });
});

describe('receipts', () => {
    const receipt = (allowed: boolean, at: string): GateReceipt => ({
        at,
        method: 'POST',
        path: `/api/persona/${USER}/a2a/v1`,
        allowed,
        error: allowed ? null : 'agent_proof_required',
        badge: allowed ? ETH_BADGE : null,
        ownerAccount: allowed ? OWNER : null,
    });

    it('chains each line to the one before it', async () => {
        const file = join(await mkdtemp(join(tmpdir(), 'gate-')), 'logs', 'receipts.jsonl');
        const sink = await FileReceipts.open(file);
        // Written together on purpose: the order in the file must still be a chain.
        await Promise.all([sink.write(receipt(false, '2026-11-19T10:00:00.000Z')), sink.write(receipt(true, '2026-11-19T10:00:01.000Z'))]);

        const lines = parseReceipts(await readFile(file, 'utf8'));
        expect(lines).toHaveLength(2);
        expect(lines[0]?.prev).toBe(CHAIN_START);
        expect(lines[1]?.prev).toBe(lines[0]?.hash);
        expect(chainHolds(lines)).toBe(true);
    });

    it('shows when a line was changed or removed', async () => {
        const file = join(await mkdtemp(join(tmpdir(), 'gate-')), 'receipts.jsonl');
        const sink = await FileReceipts.open(file);
        for (const second of ['00', '01', '02']) await sink.write(receipt(false, `2026-11-19T10:00:${second}.000Z`));
        const lines = parseReceipts(await readFile(file, 'utf8'));

        const edited = lines.map((line, index) => (index === 1 ? { ...line, allowed: true } : line));
        expect(chainHolds(edited)).toBe(false);
        expect(chainHolds([lines[0], lines[2]].filter((line) => line !== undefined))).toBe(false);
    });

    it('carries on from the last line after a restart', async () => {
        const file = join(await mkdtemp(join(tmpdir(), 'gate-')), 'receipts.jsonl');
        await (await FileReceipts.open(file)).write(receipt(false, '2026-11-19T10:00:00.000Z'));
        await (await FileReceipts.open(file)).write(receipt(true, '2026-11-19T10:05:00.000Z'));
        expect(chainHolds(parseReceipts(await readFile(file, 'utf8')))).toBe(true);
    });

    it('refuses to open a file that is not a receipt log', async () => {
        const file = join(await mkdtemp(join(tmpdir(), 'gate-')), 'receipts.jsonl');
        await writeFile(file, '{"note":"not a receipt"}\n');
        await expect(FileReceipts.open(file)).rejects.toThrow('carries no receipt hash');
    });

    it('hashes the same receipt the same way whatever the order of its keys', () => {
        const one = receipt(true, '2026-11-19T10:00:00.000Z');
        const reordered = Object.fromEntries(Object.entries(one).reverse()) as unknown as GateReceipt;
        expect(hashReceipt(CHAIN_START, reordered)).toBe(hashReceipt(CHAIN_START, one));
    });

    it('is written for every decision of the gateway, and a request passes only if it was', async () => {
        const file = join(await mkdtemp(join(tmpdir(), 'gate-')), 'receipts.jsonl');
        const { app } = gateway({ gate: { network: 'testnet', reader: new FakeRegistry(), now: NOW, receipts: await FileReceipts.open(file) } });
        await app.request(A2A, { method: 'POST', body: RPC });
        await app.request(await ethCall({ url: A2A, body: RPC }));
        const lines = parseReceipts(await readFile(file, 'utf8'));
        const decisions = lines.filter((line): line is ChainedReceipt => !isWitness(line));
        expect(decisions.map((line) => line.allowed)).toEqual([false, true]);
        expect(decisions[1]?.ownerAccount).toBe(OWNER);
        expect(chainHolds(lines)).toBe(true);
    });
});

describe("vouching for the API's own receipts", () => {
    const DIGEST = 'ab'.repeat(32);

    async function withLog() {
        const folder = await mkdtemp(join(tmpdir(), 'gate-'));
        const files = { file: join(folder, 'receipts.jsonl'), anchorsFile: join(folder, 'receipts-anchors.jsonl') };
        const log = await FileReceipts.open(files.file);
        const { app } = gateway({ receipts: { ...files, log }, gate: { network: 'testnet', reader: new FakeRegistry(), now: NOW, receipts: log } });
        const witness = (body: unknown, key: string | null = GATE_KEY) =>
            app.request(`${ORIGIN}/internal/witness`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...(key === null ? {} : { 'X-Gate-Key': key }) },
                body: JSON.stringify(body),
            });
        return { app, files, witness };
    }

    it('adds one line that names the owner and the hash, chained like every other line', async () => {
        const { app, files, witness } = await withLog();
        await app.request(A2A, { method: 'POST', body: RPC });
        const response = await witness({ subject: USER, digest: DIGEST });
        expect(response.status).toBe(200);

        const lines = parseReceipts(await readFile(files.file, 'utf8'));
        expect(lines).toHaveLength(2);
        const [decision, line] = lines;
        if (decision === undefined || line === undefined || !isWitness(line)) throw new Error('expected a decision, then a witness line');
        expect(line).toMatchObject({ kind: 'witness', subject: USER, digest: DIGEST, prev: decision.hash });
        expect(line.hash).toBe(hashWitness(decision.hash, line));
        expect(await response.json()).toEqual({ hash: line.hash });
        expect(chainHolds(lines)).toBe(true);
    });

    it('adds nothing when asked for the same receipt again', async () => {
        const { files, witness } = await withLog();
        const first = (await (await witness({ subject: USER, digest: DIGEST })).json()) as { hash: string };
        const second = (await (await witness({ subject: USER, digest: DIGEST })).json()) as { hash: string };
        expect(second.hash).toBe(first.hash);
        expect(parseReceipts(await readFile(files.file, 'utf8'))).toHaveLength(1);
    });

    it('tells the owner which anchor covers each of their receipts', async () => {
        const { app, files, witness } = await withLog();
        await witness({ subject: USER, digest: DIGEST });
        await witness({ subject: 'c8990dba-ab46-43ea-b6df-b39012e4f131', digest: 'cd'.repeat(32) });
        await witness({ subject: USER, digest: 'ef'.repeat(32) });
        await writeFile(files.anchorsFile, `${JSON.stringify({ at: '2026-11-19T11:00:00.000Z', head: 'h', count: 2, transaction: 'tx-1' })}\n`);

        const response = await app.request(`${ORIGIN}/internal/calls/${USER}`, { headers: { 'X-Gate-Key': GATE_KEY } });
        const { witnessed, calls } = (await response.json()) as { witnessed: { digest: string; anchoredIn: string | null }[]; calls: unknown[] };
        expect(calls).toEqual([]);
        expect(witnessed).toEqual([
            { digest: DIGEST, anchoredIn: 'tx-1' },
            { digest: 'ef'.repeat(32), anchoredIn: null },
        ]);
    });

    it('is for the API only, and takes nothing that is not a user id and a hash', async () => {
        const { files, witness } = await withLog();
        expect((await witness({ subject: USER, digest: DIGEST }, null)).status).toBe(401);
        expect((await witness({ subject: USER, digest: DIGEST }, 'guessed')).status).toBe(401);
        expect((await witness({ subject: 'someone', digest: DIGEST })).status).toBe(400);
        expect((await witness({ subject: USER, digest: 'not a hash' })).status).toBe(400);
        expect((await witness('nonsense')).status).toBe(400);
        await expect(readFile(files.file, 'utf8')).rejects.toThrow();
    });

    it('does not exist on a gateway that keeps no record', async () => {
        const { app } = gateway();
        const response = await app.request(`${ORIGIN}/internal/witness`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Gate-Key': GATE_KEY },
            body: JSON.stringify({ subject: USER, digest: DIGEST }),
        });
        expect(response.status).toBe(404);
    });

    it('checks one receipt against the chain, and says which part fails when one does', async () => {
        const { app, files, witness } = await withLog();
        await app.request(A2A, { method: 'POST', body: RPC });
        await witness({ subject: USER, digest: DIGEST });
        const lines = parseReceipts(await readFile(files.file, 'utf8'));
        const head = lines[1]?.hash ?? '';
        const anchored = new Map([['tx-1', new TextEncoder().encode(`playdeck-receipts-v1 2 ${head}`)]]);
        const chain = { register: async () => 'unused', registered: async (transaction: string) => anchored.get(transaction) ?? null };
        const { app: checking } = gateway({ receipts: { ...files, chain }, gate: { network: 'testnet', reader: new FakeRegistry(), now: NOW } });
        const ask = async (hash: string, user = USER) =>
            (await checking.request(`${ORIGIN}/internal/check/${user}/${hash}`, { headers: { 'X-Gate-Key': GATE_KEY } })).json();

        // Before any anchor exists, the receipt is found and said to be waiting.
        expect(await ask(DIGEST)).toEqual({ found: true, anchored: false });

        await writeFile(files.anchorsFile, `${JSON.stringify({ at: '2026-11-19T11:00:00.000Z', head, count: 2, transaction: 'tx-1' })}\n`);
        const sound = { found: true, anchored: true, inRecord: true, onChain: true, transaction: 'tx-1', head, count: 2 };
        expect(await ask(DIGEST)).toEqual(sound);
        // A decision of the gate is checked by its own hash.
        expect(await ask(lines[0]?.hash ?? '')).toEqual(sound);
        // Another owner cannot have this owner's receipt checked, and so cannot learn that it exists.
        expect(await ask(DIGEST, 'c8990dba-ab46-43ea-b6df-b39012e4f131')).toEqual({ found: false });
        expect(await ask('00'.repeat(32))).toEqual({ found: false });

        // The transaction carries something else: the record is whole, the chain does not agree.
        anchored.set('tx-1', new TextEncoder().encode(`playdeck-receipts-v1 2 ${'0'.repeat(64)}`));
        expect(await ask(DIGEST)).toMatchObject({ inRecord: true, onChain: false });

        // A line of the record is rewritten after the anchor: the record no longer leads to the anchored hash.
        anchored.set('tx-1', new TextEncoder().encode(`playdeck-receipts-v1 2 ${head}`));
        const rewritten = lines.map((line, index) => (index === 0 ? { ...line, at: '2026-11-19T09:00:00.000Z' } : line));
        await writeFile(files.file, rewritten.map((line) => JSON.stringify(line)).join('\n') + '\n');
        expect(await ask(DIGEST)).toMatchObject({ inRecord: false, onChain: true });

        expect((await checking.request(`${ORIGIN}/internal/check/${USER}/${DIGEST}`)).status).toBe(401);
        expect((await app.request(`${ORIGIN}/internal/check/${USER}/${DIGEST}`, { headers: { 'X-Gate-Key': GATE_KEY } })).status).toBe(404);
    });

    it('cannot be passed off as a decision of the gate', () => {
        const witness = { kind: 'witness' as const, at: '2026-11-19T10:00:00.000Z', subject: USER, digest: DIGEST };
        const asDecision = { at: witness.at, method: 'witness', path: witness.subject, allowed: true, error: null, badge: null, ownerAccount: null };
        expect(hashWitness(CHAIN_START, witness)).not.toBe(hashReceipt(CHAIN_START, asDecision));
    });
});

describe('asking in public whether a receipt is anchored', () => {
    const DIGEST = 'ab'.repeat(32);
    const LATER = 'ef'.repeat(32);
    const ANCHOR_AT = '2026-11-19T11:00:00.000Z';

    /**
     * A record of three lines: a refused call to the persona, then a witnessed receipt of its owner, both covered
     * by one anchor in tx-1, then a second witnessed receipt that no anchor covers yet.
     */
    async function anchoredRecord(options: { publicChecksPerMinute?: number; chainDown?: boolean } = {}) {
        const folder = await mkdtemp(join(tmpdir(), 'gate-'));
        const files = { file: join(folder, 'receipts.jsonl'), anchorsFile: join(folder, 'receipts-anchors.jsonl') };
        const log = await FileReceipts.open(files.file);
        const writing = gateway({ receipts: { ...files, log }, gate: { network: 'testnet', reader: new FakeRegistry(), now: NOW, receipts: log } });
        await writing.app.request(A2A, { method: 'POST', body: RPC });
        await log.witness({ kind: 'witness', at: '2026-11-19T10:00:00.000Z', subject: USER, digest: DIGEST });
        const [decision, witnessed] = parseReceipts(await readFile(files.file, 'utf8'));
        if (decision === undefined || witnessed === undefined) throw new Error('expected a decision and a witness line');
        await writeFile(files.anchorsFile, `${JSON.stringify({ at: ANCHOR_AT, head: witnessed.hash, count: 2, transaction: 'tx-1' })}\n`);
        await log.witness({ kind: 'witness', at: '2026-11-19T11:30:00.000Z', subject: USER, digest: LATER });

        const onChain = new Map([['tx-1', new TextEncoder().encode(`playdeck-receipts-v1 2 ${witnessed.hash}`)]]);
        const chain = {
            register: async () => 'unused',
            registered: async (transaction: string) => {
                if (options.chainDown === true) throw new Error('no node');
                return onChain.get(transaction) ?? null;
            },
        };
        const { app, api } = gateway({
            receipts: { ...files, chain, ...(options.publicChecksPerMinute === undefined ? {} : { publicChecksPerMinute: options.publicChecksPerMinute }) },
            gate: { network: 'testnet', reader: new FakeRegistry(), now: NOW },
        });
        const ask = (hash: string, headers: Record<string, string> = {}) => app.request(`${ORIGIN}/receipts/${hash}/anchor`, { headers });
        return { app, api, files, ask, decision, witnessed, onChain };
    }

    it('says which transaction anchors a receipt and when, for a witnessed receipt and for a decision of the gate, with no key', async () => {
        const { ask, decision, witnessed } = await anchoredRecord({ publicChecksPerMinute: 100 });
        const sound = { found: true, anchored: true, inRecord: true, onChain: true, transaction: 'tx-1', at: ANCHOR_AT };
        for (const hash of [DIGEST, decision.hash, witnessed.hash]) {
            const response = await ask(hash);
            expect(response.status).toBe(200);
            expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
            expect(response.headers.get('Cache-Control')).toBe('no-store');
            expect(await response.json()).toEqual(sound);
        }
        // A hash copied in upper case is the same hash.
        expect(await (await ask(DIGEST.toUpperCase())).json()).toEqual(sound);
    });

    it('says a receipt the record holds is waiting for its anchor', async () => {
        const { ask } = await anchoredRecord();
        const response = await ask(LATER);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ found: true, anchored: false });
    });

    it('says a hash the record does not hold is unknown', async () => {
        const { ask } = await anchoredRecord();
        const response = await ask('00'.repeat(32));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ found: false });
    });

    it.each([
        ['too short', 'ab'.repeat(31)],
        ['too long', 'ab'.repeat(33)],
        ['not hex', 'zz'.repeat(32)],
        ['a user id', USER],
        ['encoded path tricks', '..%2F..%2Finternal%2Fcalls'],
    ])('refuses a hash that is %s', async (_name, hash) => {
        const { ask, onChain } = await anchoredRecord();
        const response = await ask(hash);
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: 'bad_receipt_hash' });
        expect(onChain.size).toBe(1);
    });

    it('names no owner, user id, path, badge or request, and writes nothing', async () => {
        const { ask, files, decision, api } = await anchoredRecord({ publicChecksPerMinute: 100 });
        const before = await Promise.all([readFile(files.file, 'utf8'), readFile(files.anchorsFile, 'utf8')]);
        for (const hash of [DIGEST, decision.hash, LATER, '00'.repeat(32)]) {
            const text = await (await ask(hash)).text();
            expect(text).not.toContain(USER);
            expect(text).not.toContain('/api/persona');
            expect(text).not.toContain('subject');
            expect(text).not.toContain('badge');
            expect(text).not.toContain('owner');
        }
        expect(await Promise.all([readFile(files.file, 'utf8'), readFile(files.anchorsFile, 'utf8')])).toEqual(before);
        // The API is never asked: the answer comes from the gate's own record and the chain.
        expect(api.seen).toHaveLength(0);
    });

    it('says when the chain does not carry the anchored hash', async () => {
        const { ask, onChain } = await anchoredRecord();
        onChain.set('tx-1', new TextEncoder().encode(`playdeck-receipts-v1 2 ${'0'.repeat(64)}`));
        expect(await (await ask(DIGEST)).json()).toMatchObject({ anchored: true, inRecord: true, onChain: false });
    });

    it('answers 503, not a guess, when the chain cannot be asked', async () => {
        const { ask } = await anchoredRecord({ chainDown: true });
        const response = await ask(DIGEST);
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: 'chain_unavailable' });
    });

    it('counts each address, and tells one over its limit when to come back', async () => {
        const { ask } = await anchoredRecord({ publicChecksPerMinute: 2 });
        const from = (address: string) => ({ 'cf-connecting-ip': address });
        expect((await ask(DIGEST, from('203.0.113.7'))).status).toBe(200);
        expect((await ask(LATER, from('203.0.113.7'))).status).toBe(200);
        const limited = await ask(DIGEST, from('203.0.113.7'));
        expect(limited.status).toBe(429);
        expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
        expect(await limited.json()).toEqual({ error: 'rate_limited' });
        expect((await ask(DIGEST, from('198.51.100.4'))).status).toBe(200);
    });

    it('is not offered by a gateway that keeps no record, or cannot read anchors back from the chain', async () => {
        expect((await gateway().app.request(`${ORIGIN}/receipts/${DIGEST}/anchor`)).status).toBe(404);
        const folder = await mkdtemp(join(tmpdir(), 'gate-'));
        const noChain = gateway({ receipts: { file: join(folder, 'receipts.jsonl'), anchorsFile: join(folder, 'receipts-anchors.jsonl') } });
        expect((await noChain.app.request(`${ORIGIN}/receipts/${DIGEST}/anchor`)).status).toBe(404);
    });
});
