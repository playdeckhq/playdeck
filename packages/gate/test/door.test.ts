import { beforeEach, describe, expect, it } from 'vitest';

import type { DoorRule, GateOptions, GateReceipt, OwnerFactsLookup, OwnerFactsProof } from '../src/types';
import { refusalResponse, verifyRequest } from '../src/web';
import { ETH_BADGE, ethCall, FakeRegistry, NOW, OTHER_OWNER, OWNER, SOLANA_BADGE } from './fixtures';

const RECORD = '0cbe6b693bb885114e04df1e5120fc19441b404cb00675daa58f9f8f63ae4599';
const DAY = 86_400_000;
const daysAgo = (days: number): string => new Date(NOW() - days * DAY).toISOString();

const proof = (overrides: Partial<OwnerFactsProof> = {}): OwnerFactsProof => ({
    ok: true,
    badge: ETH_BADGE,
    proves: ['adult', 'eu-nationality'],
    provedOn: daysAgo(3),
    record: RECORD,
    source: 'request',
    ...overrides,
});

let registry: FakeRegistry;
let written: GateReceipt[];
let asked: string[];

beforeEach(() => {
    registry = new FakeRegistry();
    written = [];
    asked = [];
});

/** A gate behind one door rule, with a finder that answers `found` and notes why it was asked. */
function gate(rule: DoorRule | null, found: OwnerFactsProof | null | 'down' = null, extra: Partial<GateOptions> = {}): GateOptions {
    const ownerFacts: OwnerFactsLookup = async (_caller, _request, why) => {
        asked.push(why);
        if (found === 'down') throw new Error('no node');
        return found;
    };
    return {
        network: 'testnet',
        reader: registry,
        now: NOW,
        door: () => rule,
        ownerFacts,
        receipts: { write: async (receipt) => void written.push(receipt) },
        ...extra,
    };
}

async function refused(request: Request, options: GateOptions): Promise<{ status: number; body: Record<string, unknown> }> {
    const verdict = await verifyRequest(request, options);
    if (verdict.allowed) throw new Error('the caller was let in');
    const response = refusalResponse(verdict, request, options);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const FACTS: DoorRule = { level: 'facts', facts: ['adult'] };

describe('a door that asks for a fact about the owner', () => {
    it('lets in a caller whose owner proved it, and the receipt names the proof and who verified it', async () => {
        const verdict = await verifyRequest(await ethCall(), gate(FACTS, proof()));
        expect(verdict).toMatchObject({ allowed: true, level: 'verified', agent: { badge: ETH_BADGE, ownerFacts: { proves: ['adult', 'eu-nationality'], record: RECORD, source: 'request' } } });
        expect(asked).toEqual(['required']);
        expect(written[0]).toMatchObject({ allowed: true, badge: ETH_BADGE, door: { level: 'facts', facts: ['adult'], proof: RECORD, provedOn: daysAgo(3), basis: 'verified by Concordium' } });
    });

    it('403 owner_fact_missing, with the facts wanted and how to prove them, when the owner proved nothing', async () => {
        const { status, body } = await refused(await ethCall(), gate(FACTS, null));
        expect(status).toBe(403);
        expect(body).toMatchObject({ error: 'owner_fact_missing', door: { level: 'facts', facts: ['adult'], maxProofAgeDays: 90 }, extra: { buyerProof: ['adult'] } });
        expect(body.message).toContain('concordium-buyer-proof');
        // No page is configured, so no link is made up: the message carries the step in words.
        expect(body).not.toHaveProperty('how');
    });

    it('links to the page the gate names on how to prove a fact, when it names one', async () => {
        const page = 'https://docs.example/owner-facts';
        const { body } = await refused(await ethCall(), gate(FACTS, null, { ownerProofDocsUrl: page }));
        expect(body).toMatchObject({ error: 'owner_fact_missing', how: page });
        expect(body.message).toContain('Concordium wallet');
        expect(written[0]?.door).toEqual({ level: 'facts', facts: ['adult'], basis: 'verified by Concordium' });
    });

    it('403 owner_fact_missing naming the fact when the proof carries other facts', async () => {
        const { body } = await refused(await ethCall(), gate({ level: 'facts', facts: ['adult', 'eu-residence'] }, proof()));
        expect(body).toMatchObject({ error: 'owner_fact_missing', detail: 'not proved: eu-residence' });
    });

    it('403 owner_fact_wrong_badge for a proof made for another agent, however valid', async () => {
        const { status, body } = await refused(await ethCall(), gate(FACTS, proof({ badge: SOLANA_BADGE })));
        expect(status).toBe(403);
        expect(body).toMatchObject({ error: 'owner_fact_wrong_badge', detail: `the proof was made for ${SOLANA_BADGE}` });
        expect(body.message).toContain('made for another agent');
    });

    it('403 owner_fact_stale past the limit, saying when it was proved, and takes the same proof under a longer limit', async () => {
        const old = proof({ provedOn: daysAgo(91) });
        const { status, body } = await refused(await ethCall(), gate(FACTS, old));
        expect(status).toBe(403);
        expect(body).toMatchObject({ error: 'owner_fact_stale', door: { provedOn: daysAgo(91), maxProofAgeDays: 90 } });
        expect(body.message).toContain(`made on ${daysAgo(91).slice(0, 10)}`);
        expect((await verifyRequest(await ethCall(), gate({ ...FACTS, maxProofAgeDays: 365 }, old))).allowed).toBe(true);
    });

    it('403 owner_fact_missing when the proof does not check out against Concordium, naming the check', async () => {
        const { body } = await refused(await ethCall(), gate(FACTS, proof({ ok: false, failed: 'owner_credential' })));
        expect(body).toMatchObject({ error: 'owner_fact_missing', detail: 'the proof does not check out: owner_credential' });
    });

    it('503 when the proof could not be looked for, so nobody passes unchecked', async () => {
        const { status, body } = await refused(await ethCall(), gate(FACTS, 'down'));
        expect(status).toBe(503);
        expect(body.error).toBe('verification_unavailable');
    });

    it('refuses everyone when the gate has no way to check a proof', async () => {
        const { ownerFacts: _none, ...options } = gate(FACTS);
        expect((await refused(await ethCall(), options)).body).toMatchObject({ error: 'owner_fact_missing', detail: 'this gate cannot check owner facts' });
    });

    it('tells a caller with no badge at all what the door asks, in the same answer', async () => {
        const { status, body } = await refused(new Request('https://api.example.com/v1/report'), gate(FACTS));
        expect(status).toBe(401);
        expect(body).toMatchObject({ error: 'agent_proof_required', door: { level: 'facts', facts: ['adult'] }, extra: { buyerProof: ['adult'] } });
        expect(asked).toEqual([]);
    });

    it('503 when the door rule itself cannot be read', async () => {
        const options = { ...gate(null), door: () => Promise.reject(new Error('api down')) };
        expect((await refused(await ethCall(), options)).body).toMatchObject({ error: 'verification_unavailable', detail: 'door rule not read: api down' });
    });
});

describe('the other levels', () => {
    const lanes: GateOptions['lanes'] = {
        peers: async (token) => (token === 'peer-token' ? { id: 'peer-1', name: 'Sam' } : null),
        public: { limitPerCaller: { requests: 5, perSeconds: 60 }, callerOf: () => '203.0.113.9' },
    };
    const plain = (): Request => new Request('https://api.example.com/v1/report');
    const peer = (): Request => new Request('https://api.example.com/v1/report', { headers: { authorization: 'Bearer peer-token' } });

    it('anyone: every open lane passes, and the receipt says whose word that rests on', async () => {
        const options = gate({ level: 'anyone' }, null, { lanes });
        expect(await verifyRequest(plain(), options)).toMatchObject({ allowed: true, level: 'public' });
        expect(await verifyRequest(peer(), options)).toMatchObject({ allowed: true, level: 'peer' });
        expect(written.map((line) => line.door)).toEqual([
            { level: 'anyone', basis: 'asserted by the operator' },
            { level: 'anyone', basis: 'asserted by the operator' },
        ]);
    });

    it('verified: a badge passes; a caller with no credentials and a peer are told what to bring', async () => {
        const options = gate({ level: 'verified' }, null, { lanes });
        expect((await verifyRequest(await ethCall(), options)).allowed).toBe(true);
        expect(await refused(plain(), options)).toMatchObject({ status: 401, body: { error: 'agent_proof_required', door: { level: 'verified' } } });
        expect((await refused(peer(), options)).body.detail).toBe('this door is for agents with a verified owner');
        expect(written.map((line) => line.door?.basis)).toEqual(['verified by Concordium', 'asserted by the operator', 'asserted by the operator']);
    });

    it('named: a listed badge or owner passes, a peer with the owner\'s token passes, anyone else does not', async () => {
        expect((await verifyRequest(await ethCall(), gate({ level: 'named', named: [ETH_BADGE] }))).allowed).toBe(true);
        expect((await verifyRequest(await ethCall(), gate({ level: 'named', named: [OWNER] }))).allowed).toBe(true);
        expect((await verifyRequest(peer(), gate({ level: 'named', named: [] }, null, { lanes }))).allowed).toBe(true);
        const { status, body } = await refused(await ethCall(), gate({ level: 'named', named: [OTHER_OWNER] }));
        expect(status).toBe(403);
        expect(body).toMatchObject({ error: 'owner_denied', door: { level: 'named' } });
        expect((await refused(plain(), gate({ level: 'named', named: [] }, null, { lanes }))).status).toBe(401);
    });
});

describe('a door that asks for no fact', () => {
    it('reads a proof the caller offers and attaches it when it holds', async () => {
        const verdict = await verifyRequest(await ethCall(), gate({ level: 'verified' }, proof()));
        expect(verdict).toMatchObject({ allowed: true, agent: { ownerFacts: { proves: ['adult', 'eu-nationality'] } } });
        expect(asked).toEqual(['offered']);
        expect(written[0]?.door).toMatchObject({ level: 'verified', proof: RECORD });
    });

    it('never holds an offered proof against the caller: wrong badge, stale, invalid or unreachable all pass without facts', async () => {
        for (const found of [proof({ badge: SOLANA_BADGE }), proof({ provedOn: daysAgo(400) }), proof({ ok: false }), 'down' as const]) {
            const verdict = await verifyRequest(await ethCall(), gate(null, found));
            expect(verdict).toMatchObject({ allowed: true, level: 'verified' });
            expect(verdict.allowed && verdict.level === 'verified' ? verdict.agent.ownerFacts : 'none').toBeUndefined();
        }
    });

    it('writes the receipt exactly as before when no rule is in force and no proof came', async () => {
        await verifyRequest(await ethCall(), gate(null, null));
        expect(written[0]).not.toHaveProperty('door');
    });
});

describe('the gate set up with require.owner', () => {
    it('asks for those facts at every request when no door rule answers', async () => {
        const options = { ...gate(null, proof()), require: { owner: ['adult' as const] } };
        expect((await verifyRequest(await ethCall(), options)).allowed).toBe(true);
        expect(asked).toEqual(['required']);
    });
});
