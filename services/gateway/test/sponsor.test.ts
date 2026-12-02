import { Transaction, buildBasicAccountSigner, type AccountSigner } from '@concordium/web-sdk';
import { FakeRegistry, NOW } from '@linkgate/gate/testing';
import { describe, expect, it } from 'vitest';

import { createGateway } from '../src/app';
import {
    DAILY_PER_SENDER,
    MAX_SPONSORED_ENERGY,
    REVOKE_CALLS,
    REVOKES_PER_SENDER,
    SPONSORED_CALLS,
    Sponsor,
    parseSponsorCall,
    type DryRun,
    type SponsorCall,
    type SponsorNode,
    type SponsorRecord,
} from '../src/sponsor';
import type { LogStore } from '../src/store';

// Well-formed testnet accounts with no funds. The sponsor key is a fixed test key, never a real one.
const OWNER = '3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s';
const SPONSOR = '2y57FyMyqAfY7X1SuSWJ5VMt1Z3ZgxbKt9w5mGoTwqA7YcpbXr';
const OTHER = '4UC8o4m8AgTxt5VBFMdLwMCwwJQVJwjesNzW7RPXkACynrULmd';
const TEST_KEY = '22'.repeat(32);
const GATE_KEY = 'test-gate-key';
const DAY = 86_400_000;

function call(overrides: Partial<SponsorCall> = {}): SponsorCall {
    return { sender: OWNER, contract: { index: 12802n, subindex: 0n }, receiveName: 'CIS-8004.register', parameterHex: '00ab', energy: 5_000n, ...overrides };
}

function node(dryRun: DryRun | 'down' = { ok: true, usedEnergy: 3_100n }) {
    const asked: SponsorCall[] = [];
    const stub: SponsorNode = {
        async nextNonce() {
            if (dryRun === 'down') throw new Error('no node');
            return 7n;
        },
        async dryRun(sent) {
            asked.push(sent);
            if (dryRun === 'down') throw new Error('no node');
            return dryRun;
        },
    };
    return { stub, asked };
}

/** The gate's log store as the table store behaves: lines kept per name, in order. It can be made to fail. */
class MemoryLogStore implements LogStore {
    readonly logs = new Map<string, string[]>();
    failReads = false;
    failAppends = false;

    async read(name: string): Promise<string> {
        if (this.failReads) throw new Error('reading the log failed: 503');
        const lines = this.logs.get(name) ?? [];
        return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
    }

    async append(name: string, line: string): Promise<void> {
        if (this.failAppends) throw new Error('appending to the log failed: 503');
        this.logs.set(name, [...(this.logs.get(name) ?? []), line]);
    }
}

const record = (store: LogStore = new MemoryLogStore()): SponsorRecord => ({ store, file: 'gate-sponsored.jsonl' });
const LIMITS = { perSender: DAILY_PER_SENDER, total: 300 };

function sponsor(dryRun?: DryRun | 'down', clock: { now: number } = { now: Date.UTC(2026, 10, 22, 9) }, store: MemoryLogStore = new MemoryLogStore()) {
    const { stub, asked } = node(dryRun);
    return { sponsor: new Sponsor(SPONSOR, buildBasicAccountSigner(TEST_KEY), stub, () => clock.now, LIMITS, record(store)), asked, clock, store };
}

describe('the sponsor of owner transactions', () => {
    it('co-signs an allowed registry call it built itself, with the owner as sender and itself as sponsor', async () => {
        const { sponsor: s, asked } = sponsor();
        const answer = await s.sponsor(call());
        expect(answer.ok).toBe(true);
        if (!answer.ok) return;
        expect(asked).toHaveLength(1);
        const signable = Transaction.fromJSONString(answer.transaction, Transaction.signableFromJSON);
        const json = Transaction.toJSON(signable) as unknown as {
            header: { sender: string; nonce: bigint; sponsor: { account: string } };
            payload: { receiveName: string; amount: bigint };
            signatures: { sponsor?: Record<string, Record<string, string>> };
        };
        expect(json.header.sender).toBe(OWNER);
        expect(json.header.sponsor.account).toBe(SPONSOR);
        expect(json.payload.receiveName).toBe('CIS-8004.register');
        expect(BigInt(json.payload.amount)).toBe(0n);
        expect(json.signatures.sponsor?.['0']?.['0']).toMatch(/^[0-9a-f]{128}$/);
        expect(answer.sponsor).toBe(SPONSOR);
    });

    it.each([
        ['another contract', call({ contract: { index: 9999n, subindex: 0n } }), 'only calls to the Concordium Key Registry'],
        ['an entrypoint not on the list', call({ receiveName: 'CIS-8004.transfer' }), 'CIS-8004.transfer is not an owner call'],
        ['a CIS-8004 name sent to CIS-8', call({ contract: { index: 12801n, subindex: 0n } }), 'CIS-8004.register is not an owner call'],
        ['too much energy', call({ energy: MAX_SPONSORED_ENERGY + 1n }), 'at most'],
        ['a malformed sender', call({ sender: 'not-an-account' }), 'not a Concordium account address'],
        ['the sponsor itself', call({ sender: SPONSOR }), 'does not sponsor its own calls'],
    ])('refuses %s without asking the node', async (_name, refused, reason) => {
        const { sponsor: s, asked } = sponsor();
        const answer = await s.sponsor(refused);
        expect(answer).toMatchObject({ ok: false });
        if (answer.ok) return;
        expect(answer.reason).toContain(reason);
        expect(asked).toHaveLength(0);
    });

    it('refuses a call the registry would refuse on a dry run, or one that needs more energy than it asks for', async () => {
        const refused = await sponsor({ ok: false, reason: 'RejectedReceive' }).sponsor.sponsor(call());
        expect(refused).toEqual({ ok: false, status: 403, reason: 'the registry would refuse this call: RejectedReceive' });
        const hungry = await sponsor({ ok: true, usedEnergy: 6_000n }).sponsor.sponsor(call());
        expect(hungry).toMatchObject({ ok: false, reason: 'the call needs more energy than it asks for' });
    });

    it('co-signs nothing when the node cannot be asked', async () => {
        expect(await sponsor('down').sponsor.sponsor(call())).toMatchObject({ ok: false, status: 503 });
    });

    it('sponsors a few calls per account a day, and starts again the next day', async () => {
        const { sponsor: s, clock } = sponsor();
        for (let i = 0; i < DAILY_PER_SENDER; i += 1) expect((await s.sponsor(call())).ok).toBe(true);
        expect(await s.sponsor(call())).toMatchObject({ ok: false, status: 429 });
        expect((await s.sponsor(call({ sender: OTHER }))).ok).toBe(true);
        clock.now += DAY;
        expect((await s.sponsor(call())).ok).toBe(true);
    });

    it('stops for everyone once the day total is reached', async () => {
        const { stub } = node();
        const s = new Sponsor(SPONSOR, buildBasicAccountSigner(TEST_KEY), stub, () => Date.UTC(2026, 10, 22, 9), { perSender: 2, total: 3 }, record());
        expect((await s.sponsor(call())).ok).toBe(true);
        expect((await s.sponsor(call())).ok).toBe(true);
        expect((await s.sponsor(call({ sender: OTHER }))).ok).toBe(true);
        const answer = await s.sponsor(call({ sender: OTHER }));
        expect(answer).toMatchObject({ ok: false, status: 429 });
        if (!answer.ok) expect(answer.reason).toContain('Playdeck has paid for all');
    });

    it('counts each co-signed call in the day\'s log', async () => {
        const { sponsor: s, store } = sponsor();
        expect((await s.sponsor(call())).ok).toBe(true);
        const lines = store.logs.get('gate-sponsored-2026-11-22.jsonl') ?? [];
        expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([{ day: '2026-11-22', sender: OWNER, taken: 1, at: '2026-11-22T09:00:00.000Z' }]);
        const refused = await sponsor({ ok: false, reason: 'RejectedReceive' }, undefined, store).sponsor.sponsor(call());
        expect(refused.ok).toBe(false);
        expect(store.logs.get('gate-sponsored-2026-11-22.jsonl')).toHaveLength(1);
    });

    it('keeps the day\'s counts through a restart in the middle of the day', async () => {
        const store = new MemoryLogStore();
        const clock = { now: Date.UTC(2026, 10, 22, 9) };
        const before = sponsor(undefined, clock, store).sponsor;
        for (let i = 0; i < DAILY_PER_SENDER - 1; i += 1) expect((await before.sponsor(call())).ok).toBe(true);
        clock.now += 3 * 3_600_000;
        const after = sponsor(undefined, clock, store);
        await after.sponsor.load();
        expect((await after.sponsor.sponsor(call())).ok).toBe(true);
        expect(await after.sponsor.sponsor(call())).toMatchObject({ ok: false, status: 429 });
        // Refused on the count alone: the node is not asked for a sender over its limit.
        expect(after.asked).toHaveLength(1);
    });

    it('keeps the day total through a restart too', async () => {
        const store = new MemoryLogStore();
        const limits = { perSender: 5, total: 2 };
        const { stub } = node();
        const first = new Sponsor(SPONSOR, buildBasicAccountSigner(TEST_KEY), stub, () => Date.UTC(2026, 10, 22, 9), limits, record(store));
        expect((await first.sponsor(call())).ok).toBe(true);
        expect((await first.sponsor(call({ sender: OTHER }))).ok).toBe(true);
        const second = new Sponsor(SPONSOR, buildBasicAccountSigner(TEST_KEY), stub, () => Date.UTC(2026, 10, 22, 20), limits, record(store));
        const answer = await second.sponsor(call({ sender: OTHER }));
        expect(answer).toMatchObject({ ok: false, status: 429 });
        if (!answer.ok) expect(answer.reason).toContain('Playdeck has paid for all');
    });

    it('starts each UTC day from that day\'s log, after a restart or not', async () => {
        const store = new MemoryLogStore();
        const clock = { now: Date.UTC(2026, 10, 22, 23, 50) };
        const { sponsor: s } = sponsor(undefined, clock, store);
        for (let i = 0; i < DAILY_PER_SENDER; i += 1) expect((await s.sponsor(call())).ok).toBe(true);
        expect(await s.sponsor(call())).toMatchObject({ ok: false, status: 429 });
        clock.now = Date.UTC(2026, 10, 23, 0, 5);
        expect((await s.sponsor(call())).ok).toBe(true);
        const restarted = sponsor(undefined, clock, store).sponsor;
        await restarted.load();
        for (let i = 1; i < DAILY_PER_SENDER; i += 1) expect((await restarted.sponsor(call())).ok).toBe(true);
        expect(await restarted.sponsor(call())).toMatchObject({ ok: false, status: 429 });
        expect(store.logs.get('gate-sponsored-2026-11-22.jsonl')).toHaveLength(DAILY_PER_SENDER);
        expect(store.logs.get('gate-sponsored-2026-11-23.jsonl')).toHaveLength(DAILY_PER_SENDER);
    });

    it('lets only one of two calls racing for the last slot through', async () => {
        const store = new MemoryLogStore();
        // A slow node, so both calls pass the early count before either has taken its slot.
        const slow: SponsorNode = {
            nextNonce: async () => 7n,
            dryRun: () => new Promise((done) => setTimeout(() => done({ ok: true, usedEnergy: 3_100n }), 20)),
        };
        const s = new Sponsor(SPONSOR, buildBasicAccountSigner(TEST_KEY), slow, () => Date.UTC(2026, 10, 22, 9), { perSender: 3, total: 1 }, record(store));
        const answers = await Promise.all([s.sponsor(call()), s.sponsor(call({ sender: OTHER }))]);
        expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
        expect(answers.filter((answer) => !answer.ok)).toEqual([expect.objectContaining({ status: 429 })]);
        expect(store.logs.get('gate-sponsored-2026-11-22.jsonl')).toHaveLength(1);
    });

    it('co-signs nothing it could not count, and counts again once the log answers', async () => {
        const { sponsor: s, store } = sponsor();
        store.failAppends = true;
        expect(await s.sponsor(call())).toEqual({ ok: false, status: 503, reason: expect.stringContaining('could not count this call') });
        store.failAppends = false;
        expect((await s.sponsor(call())).ok).toBe(true);
        expect(store.logs.get('gate-sponsored-2026-11-22.jsonl')).toHaveLength(1);
    });

    it('co-signs nothing while the day\'s log cannot be read, and never asks the node then', async () => {
        const store = new MemoryLogStore();
        store.failReads = true;
        const { sponsor: s, asked } = sponsor(undefined, undefined, store);
        await expect(s.load()).rejects.toThrow('reading the log failed');
        expect(await s.sponsor(call())).toMatchObject({ ok: false, status: 503 });
        expect(asked).toHaveLength(0);
        store.failReads = false;
        expect((await s.sponsor(call())).ok).toBe(true);
    });

    it('co-signs nothing when a line of the day\'s log is not a count', async () => {
        const store = new MemoryLogStore();
        await store.append('gate-sponsored-2026-11-22.jsonl', '{"day":"2026-11-22","sender":5}');
        expect(await sponsor(undefined, undefined, store).sponsor.sponsor(call())).toMatchObject({ ok: false, status: 503 });
    });

    it('gives the slot back when signing fails', async () => {
        const store = new MemoryLogStore();
        const failing: AccountSigner = {
            getSignatureCount: () => 1n,
            sign: async () => {
                throw new Error('the key could not sign');
            },
        };
        const { stub } = node();
        const s = new Sponsor(SPONSOR, failing, stub, () => Date.UTC(2026, 10, 22, 9), { perSender: 1, total: 1 }, record(store));
        await expect(s.sponsor(call())).rejects.toThrow('the key could not sign');
        const counted = (store.logs.get('gate-sponsored-2026-11-22.jsonl') ?? []).map((line) => (JSON.parse(line) as { taken: number }).taken);
        expect(counted).toEqual([1, -1]);
        const again = new Sponsor(SPONSOR, buildBasicAccountSigner(TEST_KEY), stub, () => Date.UTC(2026, 10, 22, 9), { perSender: 1, total: 1 }, record(store));
        expect((await again.sponsor(call())).ok).toBe(true);
    });

    describe('a revoke, the owner\'s off switch', () => {
        const revokeAgent = (overrides: Partial<SponsorCall> = {}) => call({ receiveName: 'CIS-8004.revoke', ...overrides });
        const revokeKey = (overrides: Partial<SponsorCall> = {}) => call({ contract: { index: 12801n, subindex: 0n }, receiveName: 'CIS-8.revoke', ...overrides });
        const lines = (store: MemoryLogStore) => (store.logs.get('gate-sponsored-2026-11-22.jsonl') ?? []).map((line) => JSON.parse(line) as { taken: number; budget?: string });
        const calls = (store: MemoryLogStore) => lines(store).filter((line) => line.budget === undefined);
        const revokes = (store: MemoryLogStore) => lines(store).filter((line) => line.budget === 'revoke');

        it('names only revoke entrypoints that are on the sponsored list', () => {
            const listed = [...SPONSORED_CALLS.values()].flatMap((entrypoints) => [...entrypoints]);
            expect([...REVOKE_CALLS].every((entrypoint) => listed.includes(entrypoint))).toBe(true);
            expect([...REVOKE_CALLS].every((entrypoint) => entrypoint.endsWith('.revoke'))).toBe(true);
        });

        it('is co-signed after the sender has spent its free calls, while other calls of that sender are refused', async () => {
            const { sponsor: s, store } = sponsor();
            for (let i = 0; i < DAILY_PER_SENDER; i += 1) expect((await s.sponsor(call())).ok).toBe(true);
            expect(await s.sponsor(call())).toMatchObject({ ok: false, status: 429 });
            expect(await s.sponsor(call({ receiveName: 'CIS-8004.setAgentURI' }))).toMatchObject({ ok: false, status: 429 });

            const agent = await s.sponsor(revokeAgent());
            const key = await s.sponsor(revokeKey());
            expect(agent.ok).toBe(true);
            expect(key.ok).toBe(true);
            if (!agent.ok) return;
            const json = Transaction.toJSON(Transaction.fromJSONString(agent.transaction, Transaction.signableFromJSON)) as unknown as {
                header: { sender: string; sponsor: { account: string } };
                payload: { receiveName: string };
            };
            expect(json.header.sender).toBe(OWNER);
            expect(json.header.sponsor.account).toBe(SPONSOR);
            expect(json.payload.receiveName).toBe('CIS-8004.revoke');
            expect(calls(store)).toHaveLength(DAILY_PER_SENDER);
            expect(revokes(store)).toHaveLength(2);
        });

        it('is co-signed after all senders together have spent the day\'s total, while other calls are refused', async () => {
            const store = new MemoryLogStore();
            const { stub } = node();
            const s = new Sponsor(SPONSOR, buildBasicAccountSigner(TEST_KEY), stub, () => Date.UTC(2026, 10, 22, 9), { perSender: 5, total: 2 }, record(store));
            expect((await s.sponsor(call())).ok).toBe(true);
            expect((await s.sponsor(call({ sender: OTHER }))).ok).toBe(true);
            const refused = await s.sponsor(call({ sender: OTHER }));
            expect(refused).toMatchObject({ ok: false, status: 429 });
            if (!refused.ok) expect(refused.reason).toContain('Playdeck has paid for all the transactions');

            expect((await s.sponsor(revokeAgent({ sender: OTHER }))).ok).toBe(true);
            expect((await s.sponsor(revokeKey({ sender: OTHER }))).ok).toBe(true);
            expect(calls(store)).toHaveLength(2);
        });

        it('is counted on its own budget: the sixth revoke of one sender in a day is refused, other senders and the next day go on', async () => {
            const { sponsor: s, store, clock, asked } = sponsor();
            expect(REVOKES_PER_SENDER).toBe(5);
            for (let i = 0; i < REVOKES_PER_SENDER; i += 1) expect((await s.sponsor(i % 2 === 0 ? revokeAgent() : revokeKey())).ok).toBe(true);
            const sixth = await s.sponsor(revokeAgent());
            expect(sixth).toMatchObject({ ok: false, status: 429 });
            if (!sixth.ok) expect(sixth.reason).toContain(`${REVOKES_PER_SENDER} free revokes today`);
            // Refused on the count alone: the node is not asked for a sender over its revoke budget.
            expect(asked).toHaveLength(REVOKES_PER_SENDER);
            expect(revokes(store)).toHaveLength(REVOKES_PER_SENDER);
            expect((await s.sponsor(revokeAgent({ sender: OTHER }))).ok).toBe(true);
            clock.now += DAY;
            expect((await s.sponsor(revokeAgent())).ok).toBe(true);
        });

        it('writes a revoke\'s line apart from the others, and reads both back after a restart', async () => {
            const store = new MemoryLogStore();
            const limits = { perSender: 1, total: 1, revokes: { perSender: 2, total: 10 } };
            const { stub } = node();
            const first = new Sponsor(SPONSOR, buildBasicAccountSigner(TEST_KEY), stub, () => Date.UTC(2026, 10, 22, 9), limits, record(store));
            expect((await first.sponsor(revokeAgent())).ok).toBe(true);
            expect((await first.sponsor(revokeKey())).ok).toBe(true);
            expect(store.logs.get('gate-sponsored-2026-11-22.jsonl')?.map((line) => JSON.parse(line) as unknown)).toEqual([
                { day: '2026-11-22', sender: OWNER, taken: 1, at: '2026-11-22T09:00:00.000Z', budget: 'revoke' },
                { day: '2026-11-22', sender: OWNER, taken: 1, at: '2026-11-22T09:00:00.000Z', budget: 'revoke' },
            ]);
            const second = new Sponsor(SPONSOR, buildBasicAccountSigner(TEST_KEY), stub, () => Date.UTC(2026, 10, 22, 20), limits, record(store));
            await second.load();
            expect(await second.sponsor(revokeAgent())).toMatchObject({ ok: false, status: 429 });
            // Two revokes used none of the day's one free call.
            expect((await second.sponsor(call())).ok).toBe(true);
            expect(await second.sponsor(call({ sender: OTHER }))).toMatchObject({ ok: false, status: 429 });
        });

        it('stops for everyone once the day\'s revoke total is reached, and leaves owner calls alone', async () => {
            const store = new MemoryLogStore();
            const { stub } = node();
            const s = new Sponsor(SPONSOR, buildBasicAccountSigner(TEST_KEY), stub, () => Date.UTC(2026, 10, 22, 9), { perSender: 5, total: 5, revokes: { perSender: 5, total: 2 } }, record(store));
            expect((await s.sponsor(revokeAgent())).ok).toBe(true);
            expect((await s.sponsor(revokeAgent({ sender: OTHER }))).ok).toBe(true);
            const refused = await s.sponsor(revokeKey({ sender: OTHER }));
            expect(refused).toMatchObject({ ok: false, status: 429 });
            if (!refused.ok) expect(refused.reason).toContain('Playdeck has paid for all the revokes');
            expect((await s.sponsor(call())).ok).toBe(true);
            expect((await s.sponsor(call({ sender: OTHER }))).ok).toBe(true);
        });

        it('with its budget spent, blocks no owner call: revokes never use up the other budget', async () => {
            const { sponsor: s, store } = sponsor();
            for (let i = 0; i < REVOKES_PER_SENDER; i += 1) expect((await s.sponsor(revokeAgent())).ok).toBe(true);
            expect(await s.sponsor(revokeAgent())).toMatchObject({ ok: false, status: 429 });
            for (let i = 0; i < DAILY_PER_SENDER; i += 1) expect((await s.sponsor(call())).ok).toBe(true);
            expect(await s.sponsor(call())).toMatchObject({ ok: false, status: 429 });
            expect(calls(store)).toHaveLength(DAILY_PER_SENDER);
            expect(revokes(store)).toHaveLength(REVOKES_PER_SENDER);
        });

        it('lets only one of two revokes racing for the last revoke slot through', async () => {
            const store = new MemoryLogStore();
            const slow: SponsorNode = {
                nextNonce: async () => 7n,
                dryRun: () => new Promise((done) => setTimeout(() => done({ ok: true, usedEnergy: 3_100n }), 20)),
            };
            const s = new Sponsor(SPONSOR, buildBasicAccountSigner(TEST_KEY), slow, () => Date.UTC(2026, 10, 22, 9), { ...LIMITS, revokes: { perSender: 3, total: 1 } }, record(store));
            const answers = await Promise.all([s.sponsor(revokeAgent()), s.sponsor(revokeAgent({ sender: OTHER }))]);
            expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
            expect(answers.filter((answer) => !answer.ok)).toEqual([expect.objectContaining({ status: 429 })]);
            expect(revokes(store)).toHaveLength(1);
        });

        it('is co-signed uncounted while the day\'s log cannot be read, when every other call is refused', async () => {
            const { sponsor: s, store } = sponsor();
            store.failReads = true;
            expect(await s.sponsor(call())).toMatchObject({ ok: false, status: 503 });
            for (let i = 0; i <= REVOKES_PER_SENDER; i += 1) expect((await s.sponsor(revokeAgent())).ok).toBe(true);
            expect((await s.sponsor(revokeKey())).ok).toBe(true);
            expect(lines(store)).toEqual([]);
        });

        it('is co-signed uncounted while its slot cannot be written down, when every other call is refused', async () => {
            const { sponsor: s, store } = sponsor();
            store.failAppends = true;
            expect(await s.sponsor(call())).toMatchObject({ ok: false, status: 503 });
            expect((await s.sponsor(revokeAgent())).ok).toBe(true);
            store.failAppends = false;
            expect((await s.sponsor(revokeAgent())).ok).toBe(true);
            expect(revokes(store)).toHaveLength(1);
        });

        it('is co-signed while a line of the day\'s log is not a count, when every other call is refused', async () => {
            const store = new MemoryLogStore();
            await store.append('gate-sponsored-2026-11-22.jsonl', '{"day":"2026-11-22","sender":"x","taken":1,"budget":"something else"}');
            const { sponsor: s } = sponsor(undefined, undefined, store);
            expect(await s.sponsor(call())).toMatchObject({ ok: false, status: 503 });
            expect((await s.sponsor(revokeAgent())).ok).toBe(true);
        });

        it.each([
            ['to the other registry', revokeKey({ contract: { index: 12802n, subindex: 0n } }), 'CIS-8.revoke is not an owner call'],
            ['to another contract', revokeAgent({ contract: { index: 9999n, subindex: 0n } }), 'only calls to the Concordium Key Registry'],
            ['with too much energy', revokeAgent({ energy: MAX_SPONSORED_ENERGY + 1n }), 'at most'],
            ['from a malformed sender', revokeAgent({ sender: 'not-an-account' }), 'not a Concordium account address'],
            ['from the sponsor itself', revokeAgent({ sender: SPONSOR }), 'does not sponsor its own calls'],
        ])('is still refused when sent %s, without asking the node', async (_name, refused, reason) => {
            const { sponsor: s, asked } = sponsor();
            const answer = await s.sponsor(refused);
            expect(answer).toMatchObject({ ok: false });
            if (answer.ok) return;
            expect(answer.reason).toContain(reason);
            expect(asked).toHaveLength(0);
        });

        it('is still dry-run first: one the registry would refuse, or that needs more energy than it asks, is not co-signed or counted', async () => {
            const store = new MemoryLogStore();
            expect(await sponsor({ ok: false, reason: 'RejectedReceive' }, undefined, store).sponsor.sponsor(revokeAgent())).toEqual({
                ok: false,
                status: 403,
                reason: 'the registry would refuse this call: RejectedReceive',
            });
            expect(await sponsor({ ok: true, usedEnergy: 6_000n }, undefined, store).sponsor.sponsor(revokeKey())).toMatchObject({ ok: false, reason: 'the call needs more energy than it asks for' });
            expect(await sponsor('down', undefined, store).sponsor.sponsor(revokeAgent())).toMatchObject({ ok: false, status: 503 });
            expect(lines(store)).toEqual([]);
        });

        it('gives its slot back when signing fails', async () => {
            const store = new MemoryLogStore();
            const failing: AccountSigner = {
                getSignatureCount: () => 1n,
                sign: async () => {
                    throw new Error('the key could not sign');
                },
            };
            const s = new Sponsor(SPONSOR, failing, node().stub, () => Date.UTC(2026, 10, 22, 9), LIMITS, record(store));
            await expect(s.sponsor(revokeAgent())).rejects.toThrow('the key could not sign');
            expect(revokes(store).map((line) => line.taken)).toEqual([1, -1]);
            expect(calls(store)).toEqual([]);
        });
    });

    it('reads a call as the API passes it on, and nothing else', () => {
        const body = {
            sender: OWNER,
            network: 'testnet',
            call: { contract_address: { index: 12802, subindex: 0 }, receive_name: 'CIS-8004.revoke', parameter_hex: '0a0b', suggested_energy: 4000 },
        };
        expect(parseSponsorCall(body)).toEqual({ sender: OWNER, contract: { index: 12802n, subindex: 0n }, receiveName: 'CIS-8004.revoke', parameterHex: '0a0b', energy: 4000n });
        expect(parseSponsorCall({ ...body, network: 'mainnet' })).toBe('only Concordium testnet calls are sponsored');
        expect(parseSponsorCall({ ...body, call: { ...body.call, parameter_hex: 'xyz' } })).toBe('the call has no entrypoint or parameter');
        expect(parseSponsorCall(null)).toBe('the request is not a registry call');
    });
});

describe('the sponsor route on the gate', () => {
    function gate(answer: Awaited<ReturnType<Sponsor['sponsor']>>) {
        const asked: SponsorCall[] = [];
        const app = createGateway({
            upstream: 'http://persona.internal:8000',
            gateKey: GATE_KEY,
            gate: { network: 'testnet', reader: new FakeRegistry(), now: NOW },
            fetch: async () => new Response('unused', { status: 500 }),
            sponsor: {
                async sponsor(sent) {
                    asked.push(sent);
                    return answer;
                },
            },
        });
        return { app, asked };
    }
    const body = JSON.stringify({ sender: OWNER, call: { contract_address: { index: 12802, subindex: 0 }, receive_name: 'CIS-8004.register', parameter_hex: '00', suggested_energy: 5000 } });

    it('answers only the API', async () => {
        const { app, asked } = gate({ ok: true, sponsor: SPONSOR, transaction: '{}', expiry: '1' });
        expect((await app.request('/internal/sponsor', { method: 'POST', body })).status).toBe(401);
        expect(asked).toHaveLength(0);
    });

    it('hands back the co-signed call, or the plain reason it was refused', async () => {
        const headers = { 'X-Gate-Key': GATE_KEY, 'Content-Type': 'application/json' };
        const yes = await gate({ ok: true, sponsor: SPONSOR, transaction: '{"version":1}', expiry: '1800000000' }).app.request('/internal/sponsor', { method: 'POST', body, headers });
        expect(yes.status).toBe(200);
        expect(await yes.json()).toEqual({ sponsored: true, sponsor: SPONSOR, transaction: '{"version":1}', expiry: '1800000000' });
        const no = await gate({ ok: false, status: 403, reason: 'CIS-8004.transfer is not an owner call that is sponsored' }).app.request('/internal/sponsor', { method: 'POST', body, headers });
        expect(no.status).toBe(403);
        expect(await no.json()).toEqual({ sponsored: false, reason: 'CIS-8004.transfer is not an owner call that is sponsored' });
        const junk = await gate({ ok: true, sponsor: SPONSOR, transaction: '{}', expiry: '1' }).app.request('/internal/sponsor', { method: 'POST', body: '{}', headers });
        expect(junk.status).toBe(400);
    });
});
