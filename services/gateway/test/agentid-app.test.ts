import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ETH_ACCOUNT, ETH_BADGE, ethCall, FakeRegistry, NOW, OWNER } from '@linkgate/gate/testing';
import type { AgentIdLookup, AgentIdPerson, GateReceipt } from '@linkgate/gate/web';
import type { FacilitatorClient } from '@x402/core/server';
import { describe, expect, it } from 'vitest';

import { createGateway, type GatewayConfig } from '../src/app';
import { personaDoors } from '../src/door';
import { NETWORK } from '../src/pay';
import { chainHolds, FileReceipts, parseReceipts } from '../src/receipts';

// The Agent ID lane through the whole gateway: the ledger on BNB Chain is a stub, the persona API is held in
// memory. What is under test is what the gateway tells the API about such a caller, and what it never lets through.

const USER = '3c000ac7-9ca4-493c-8d8e-89cdc5d45b60';
const ORIGIN = 'https://agents.example.com';
const A2A = `${ORIGIN}/api/persona/${USER}/a2a/v1`;
const UPSTREAM = 'http://persona.internal:8000';
const GATE_KEY = 'test-gate-key';
const RPC = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'hi' }] } } });

const KEY = ETH_ACCOUNT.address.toLowerCase();
const PERSON: AgentIdPerson = {
    owner: '0x1111111111111111111111111111111111111111',
    key: KEY,
    chain: 'eip155:56',
    ledger: '0x00000000000000000000000000000000000000aa',
    credential: 'agent-id',
};
const SENT_BY_THE_GATEWAY = {
    'x-caller-lane': 'agent-id',
    'x-agent-id-owner': PERSON.owner,
    'x-agent-id-key': `eip155:56:${KEY}`,
    'x-agent-id-ledger': PERSON.ledger,
    'x-agent-id-credential': 'agent-id',
    'x-gate-key': GATE_KEY,
};
/** What a caller might send to pass for someone the ledger vouches for. */
const FORGED = {
    'X-Caller-Lane': 'agent-id',
    'X-Agent-Id-Owner': '0x9999999999999999999999999999999999999999',
    'X-Agent-Id-Key': 'eip155:56:0x9999999999999999999999999999999999999999',
    'X-Agent-Id-Ledger': '0x9999999999999999999999999999999999999999',
    'X-Agent-Id-Credential': 'agent-id',
    'X-Gate-Key': 'guessed',
};

/** A ledger that knows one key. Anything else has nobody behind it. */
const knows: AgentIdLookup = async (key) => (key === KEY ? PERSON : null);

type Rule = { level: string | null; facts?: string[]; named?: string[]; max_proof_age_days?: number; agent_id?: boolean };

/** The persona API as the gateway sees it: the owner's door rule, a price, and the persona itself. */
function fakeApi(options: { price?: string | null; rule?: Rule } = {}) {
    const seen: { path: string; headers: Headers }[] = [];
    const send: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        seen.push({ path: url.pathname, headers: new Headers(init?.headers) });
        if (url.pathname.endsWith('/door/reach')) return Response.json(options.rule ?? { level: null });
        if (url.pathname.endsWith('/price')) return Response.json({ micro_ccd: options.price ?? null, pay_to: OWNER });
        return Response.json({ jsonrpc: '2.0', id: 1, result: 'from the persona' });
    };
    const delivered = () => seen.filter((call) => call.path.endsWith('/a2a/v1'));
    return { send, seen, delivered };
}

function gateway(lookup: AgentIdLookup | null = knows, api = fakeApi(), overrides: Partial<GatewayConfig> = {}) {
    const written: GateReceipt[] = [];
    const app = createGateway({
        upstream: UPSTREAM,
        gateKey: GATE_KEY,
        gate: {
            network: 'testnet',
            reader: new FakeRegistry(),
            now: NOW,
            receipts: { write: async (receipt) => void written.push(receipt) },
            door: personaDoors({ upstream: UPSTREAM, gateKey: GATE_KEY, fetch: api.send, now: NOW }),
        },
        open: { peers: true, publicPerMinute: 5, ...(lookup === null ? {} : { agentId: lookup }) },
        fetch: api.send,
        ...overrides,
    });
    return { app, api, written };
}

/** A request signed with the Ethereum key and carrying no badge: the caller of this lane. */
const unbadged = (url = A2A): Promise<Request> => ethCall({ url, body: RPC, badge: null });

/** The same request with more headers on it. None of them is covered by the signature. */
async function withHeaders(request: Request, extra: Record<string, string>): Promise<Request> {
    const headers = new Headers(request.headers);
    for (const [name, value] of Object.entries(extra)) headers.set(name, value);
    return new Request(request.url, { method: request.method, headers, body: await request.text() });
}

const errorOf = async (response: Response): Promise<string> => ((await response.json()) as { error: string }).error;
const namesOf = (headers: Headers | undefined): string[] => [...(headers?.keys() ?? [])];

describe('a caller whose key an Agent ID holder stands behind', () => {
    it('reaches the API named as the ledger named it, and never as a verified agent', async () => {
        const { app, api, written } = gateway();
        const response = await app.request(await unbadged());
        expect(response.status).toBe(200);

        const [delivered] = api.delivered();
        for (const [name, value] of Object.entries(SENT_BY_THE_GATEWAY)) expect(delivered?.headers.get(name)).toBe(value);
        expect(namesOf(delivered?.headers).filter((name) => name.startsWith('x-verified-'))).toEqual([]);
        expect(written).toMatchObject([{ allowed: true, level: 'agent-id', badge: null, ownerAccount: null, person: { owner: PERSON.owner, key: KEY } }]);
    });

    it('cannot write its own lane, owner or gate key: the API sees only what the gateway read', async () => {
        const { app, api } = gateway();
        expect((await app.request(await withHeaders(await unbadged(), FORGED))).status).toBe(200);
        const [delivered] = api.delivered();
        for (const [name, value] of Object.entries(SENT_BY_THE_GATEWAY)) expect(delivered?.headers.get(name)).toBe(value);
    });

    it('is the only caller named that way: a public or a badge caller sending the headers gains nothing', async () => {
        const { app, api } = gateway();
        const forgedOwner = { 'X-Agent-Id-Owner': FORGED['X-Agent-Id-Owner'], 'X-Agent-Id-Key': FORGED['X-Agent-Id-Key'], 'X-Agent-Id-Ledger': FORGED['X-Agent-Id-Ledger'], 'X-Agent-Id-Credential': 'agent-id' };

        expect((await app.request(new Request(A2A, { method: 'POST', headers: { ...FORGED, 'cf-connecting-ip': '203.0.113.7' }, body: RPC }))).status).toBe(200);
        expect((await app.request(await withHeaders(await ethCall({ url: A2A, body: RPC }), { ...forgedOwner, 'X-Caller-Lane': 'agent-id' }))).status).toBe(200);

        const [asPublic, asBadge] = api.delivered();
        expect(asPublic?.headers.get('x-caller-lane')).toBe('public');
        expect(asBadge?.headers.get('x-caller-lane')).toBe('verified');
        expect(asBadge?.headers.get('x-verified-agent-badge')).toBe(ETH_BADGE);
        for (const delivered of [asPublic, asBadge]) {
            expect(namesOf(delivered?.headers).filter((name) => name.startsWith('x-agent-id-'))).toEqual([]);
            expect(delivered?.headers.get('x-gate-key')).toBe(GATE_KEY);
        }
    });

    it('is turned away when nobody stands behind its key, and told how to change that', async () => {
        const { app, api, written } = gateway(async () => null);
        const response = await app.request(await unbadged());
        expect(response.status).toBe(401);
        expect(await errorOf(response)).toBe('agent_id_not_bound');
        expect(api.delivered()).toHaveLength(0);
        expect(written).toMatchObject([{ allowed: false, error: 'agent_id_not_bound', level: 'agent-id' }]);
        expect(written[0]).not.toHaveProperty('person');
    });

    it('is turned away, not let in, while BNB Chain cannot be read', async () => {
        const { app, api, written } = gateway(async () => {
            throw new Error('BNB Chain could not be read: no endpoint answered');
        });
        const response = await app.request(await unbadged());
        expect(response.status).toBe(503);
        expect(await errorOf(response)).toBe('verification_unavailable');
        expect(api.delivered()).toHaveLength(0);
        expect(written).toMatchObject([{ allowed: false, error: 'verification_unavailable' }]);
    });

    it('does not exist on a gateway with no ledger named: the caller is asked for a badge as before', async () => {
        const { app, api } = gateway(null);
        const response = await app.request(await unbadged());
        expect(response.status).toBe(401);
        expect(await errorOf(response)).toBe('badge_header_missing');
        expect(api.delivered()).toHaveLength(0);
    });

    it('is not taken at a persona id written in capitals', async () => {
        const { app, api } = gateway();
        const response = await app.request(await unbadged(`${ORIGIN}/api/persona/${USER.toUpperCase()}/a2a/v1`));
        expect(response.status).toBe(404);
        expect(api.seen).toHaveLength(0);
    });
});

describe('a persona with a price', () => {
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

    it('does not take an Agent ID caller: never free, never charged, and the receipt says it was not let in', async () => {
        const bank = facilitator();
        const { app, api, written } = gateway(knows, fakeApi({ price: '20000' }), { payments: { facilitator: bank.client } });
        const response = await app.request(await unbadged());
        expect(response.status).toBe(403);
        expect(await errorOf(response)).toBe('paid_calls_need_a_badge');
        expect(api.delivered()).toHaveLength(0);
        expect(bank.asked.verify).toBe(0);
        expect(written).toMatchObject([{ allowed: false, error: 'payment_required', level: 'agent-id' }]);
    });

    it('takes the caller when the owner asks no price', async () => {
        const { app, api } = gateway(knows, fakeApi({ price: null }), { payments: { facilitator: facilitator().client } });
        expect((await app.request(await unbadged())).status).toBe(200);
        expect(api.delivered()).toHaveLength(1);
    });
});

describe("the owner's door on this lane", () => {
    const at = (rule: Rule) => gateway(knows, fakeApi({ rule }));

    it('stays closed at "agents with a verified owner" unless the owner chose to take Agent ID holders', async () => {
        const closed = at({ level: 'verified', facts: [], named: [], max_proof_age_days: 90 });
        const response = await closed.app.request(await unbadged());
        expect(response.status).toBe(401);
        expect(await errorOf(response)).toBe('agent_proof_required');
        expect(closed.api.delivered()).toHaveLength(0);
        // The ledger was not what decided this, and the receipt does not say it was.
        expect(closed.written).toMatchObject([{ allowed: false, door: { level: 'verified', basis: 'asserted by the operator' } }]);

        const opened = at({ level: 'verified', facts: [], named: [], max_proof_age_days: 90, agent_id: true });
        expect((await opened.app.request(await unbadged())).status).toBe(200);
        expect(opened.api.delivered()[0]?.headers.get('x-caller-lane')).toBe('agent-id');
        expect(opened.written).toMatchObject([{ allowed: true, level: 'agent-id', door: { level: 'verified', basis: 'Agent ID read from BNB Chain' } }]);
    });

    it('opens a door that asks for a proved fact only with the same choice', async () => {
        const closed = at({ level: 'facts', facts: ['adult'], named: [], max_proof_age_days: 90 });
        expect((await closed.app.request(await unbadged())).status).toBe(401);
        expect(closed.api.delivered()).toHaveLength(0);
        const opened = at({ level: 'facts', facts: ['adult'], named: [], max_proof_age_days: 90, agent_id: true });
        expect((await opened.app.request(await unbadged())).status).toBe(200);
    });

    it('stays closed at "only agents I named", whatever the choice', async () => {
        for (const rule of [
            { level: 'named', facts: [], named: [], max_proof_age_days: 90, agent_id: true },
            { level: 'named', facts: [], named: [ETH_BADGE, OWNER], max_proof_age_days: 90, agent_id: true },
        ]) {
            const { app, api } = at(rule);
            expect((await app.request(await unbadged())).status).toBe(403);
            expect(api.delivered()).toHaveLength(0);
        }
    });
});

describe('the record of a call on this lane', () => {
    it('carries who stood behind the caller, under the hash, and the owner is shown it', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'gate-agentid-'));
        const files = { file: join(folder, 'receipts.jsonl'), anchorsFile: join(folder, 'receipts-anchors.jsonl') };
        const api = fakeApi();
        const { app } = gateway(knows, api, {
            receipts: files,
            gate: { network: 'testnet', reader: new FakeRegistry(), now: NOW, receipts: await FileReceipts.open(files.file) },
        });
        expect((await app.request(await unbadged())).status).toBe(200);
        expect((await app.request(await ethCall({ url: A2A, body: RPC }))).status).toBe(200);

        const person = { owner: PERSON.owner, key: KEY, chain: 'eip155:56', ledger: PERSON.ledger, restsOn: 'Agent ID (one per user, non-transferable), read from BNB Chain' };
        const lines = parseReceipts(await readFile(files.file, 'utf8'));
        expect(chainHolds(lines)).toBe(true);
        expect(lines[0]).toMatchObject({ allowed: true, level: 'agent-id', badge: null, ownerAccount: null, person });
        expect(chainHolds([{ ...lines[0], person: { ...person, owner: '0x2222222222222222222222222222222222222222' } } as (typeof lines)[number], ...lines.slice(1)])).toBe(false);

        const response = await app.request(`${ORIGIN}/internal/calls/${USER}`, { headers: { 'X-Gate-Key': GATE_KEY } });
        const { calls } = (await response.json()) as { calls: { level: string | null; badge: string | null; person: typeof person | null }[] };
        // Newest first: the badge caller, then the Agent ID caller.
        expect(calls.map((entry) => [entry.level, entry.badge, entry.person])).toEqual([
            ['verified', ETH_BADGE, null],
            ['agent-id', null, person],
        ]);
    });
});
