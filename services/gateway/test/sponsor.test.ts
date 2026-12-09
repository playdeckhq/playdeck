import { AccountAddress, Transaction, buildBasicAccountSigner, type AccountSigner } from '@concordium/web-sdk';
import { FakeRegistry, NOW } from '@linkgate/gate/testing';
import { describe, expect, it } from 'vitest';

import { createGateway } from '../src/app';
import { canonicalAccount } from '../src/concordium';
import {
    DAILY_PER_CALLER,
    MAX_SPONSORED_AMOUNT,
    MAX_SPONSORED_ENERGY,
    REVOKE_CALLS,
    SPONSORED_CALLS,
    Sponsor,
    parseSponsorCall,
    type DryRun,
    type SponsorCall,
    type SponsorNode,
    type SponsorRecord,
    sponsoredCalls,
} from '../src/sponsor';
import type { LogStore } from '../src/store';

// Well-formed testnet accounts with no funds. The sponsor key is a fixed test key, never a real one.
const OWNER = '3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s';
const SPONSOR = '2y57FyMyqAfY7X1SuSWJ5VMt1Z3ZgxbKt9w5mGoTwqA7YcpbXr';

/** Another address of the same account: the first 29 bytes kept, the last 3 changed, written out again in base58check. */
function aliasOf(address: string, last: [number, number, number]): string {
    const bytes = new Uint8Array(AccountAddress.toBuffer(AccountAddress.fromBase58(address)));
    bytes.set(last, 29);
    return AccountAddress.toBase58(AccountAddress.fromBuffer(bytes.buffer));
}
const SPONSOR_ALIAS = aliasOf(SPONSOR, [0xff, 0xfe, 0xfd]);
const OTHER = '4UC8o4m8AgTxt5VBFMdLwMCwwJQVJwjesNzW7RPXkACynrULmd';
const TEST_KEY = '22'.repeat(32);
// Callers as the API names them: its keyed hash of the signed-in user, never the user id.
const OWNER_CALLER = 'a1'.repeat(32);
const OTHER_CALLER = 'b2'.repeat(32);
const GATE_KEY = 'test-gate-key';
const DAY = 86_400_000;

function call(overrides: Partial<SponsorCall> = {}): SponsorCall {
    return { caller: OWNER_CALLER, sender: OWNER, contract: { index: 12802n, subindex: 0n }, receiveName: 'CIS-8004.register', parameterHex: '00ab', energy: 5_000n, ...overrides };
}

/** A call from another signed-in person, for their own account. */
const otherCall = (overrides: Partial<SponsorCall> = {}): SponsorCall => call({ caller: OTHER_CALLER, sender: OTHER, ...overrides });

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
const LIMITS = { perCaller: DAILY_PER_CALLER, total: 300 };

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
        ['an alias of the sponsor', call({ sender: SPONSOR_ALIAS }), 'does not sponsor its own calls'],
        ['another alias of the sponsor', call({ sender: aliasOf(SPONSOR, [0, 0, 1]) }), 'does not sponsor its own calls'],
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

    it('sponsors a few calls per caller a day, and starts again the next day', async () => {
        const { sponsor: s, clock } = sponsor();
        for (let i = 0; i < DAILY_PER_CALLER; i += 1) expect((await s.sponsor(call())).ok).toBe(true);
        expect(await s.sponsor(call())).toMatchObject({ ok: false, status: 429 });
        expect((await s.sponsor(otherCall())).ok).toBe(true);
        clock.now += DAY;
        expect((await s.sponsor(call())).ok).toBe(true);
    });

    it('counts a call on whoever asked for it, so naming an owner\'s account never spends that owner\'s free calls', async () => {
        // The API passes on a call naming any sender while the caller's own key is not bound yet, and a slot is taken
        // before anyone signs: a stranger signed in to Playdeck can name the owner's account as often as they like.
        const { sponsor: s, store } = sponsor();
        for (let i = 0; i < DAILY_PER_CALLER; i += 1) expect((await s.sponsor(call({ caller: OTHER_CALLER }))).ok).toBe(true);
        expect(await s.sponsor(call({ caller: OTHER_CALLER }))).toMatchObject({ ok: false, status: 429, reason: expect.stringContaining('you have had') });
        // The owner still has every one of theirs.
        for (let i = 0; i < DAILY_PER_CALLER; i += 1) expect((await s.sponsor(call())).ok).toBe(true);
        expect(await s.sponsor(call())).toMatchObject({ ok: false, status: 429 });
        const callers = (store.logs.get('gate-sponsored-2026-11-22.jsonl') ?? []).map((line) => (JSON.parse(line) as { caller: string }).caller);
        expect(callers.filter((caller) => caller === OWNER_CALLER)).toHaveLength(DAILY_PER_CALLER);
        expect(callers.filter((caller) => caller === OTHER_CALLER)).toHaveLength(DAILY_PER_CALLER);
    });

    it('counts a line written before callers were counted towards the day\'s total only', async () => {
        const store = new MemoryLogStore();
        const before = JSON.stringify({ day: '2026-11-22', sender: OWNER, taken: 1, at: '2026-11-22T08:00:00.000Z' });
        for (let i = 0; i < 3; i += 1) await store.append('gate-sponsored-2026-11-22.jsonl', before);
        const { stub } = node();
        const s = new Sponsor(SPONSOR, buildBasicAccountSigner(TEST_KEY), stub, () => Date.UTC(2026, 10, 22, 9), { perCaller: 2, total: 5 }, record(store));
        await s.load();
        // Nobody can say whose free calls those lines used, so no caller's are spent by them.
        expect((await s.sponsor(call())).ok).toBe(true);
        expect((await s.sponsor(call())).ok).toBe(true);
        const answer = await s.sponsor(otherCall());
        expect(answer).toMatchObject({ ok: false, status: 429 });
        if (!answer.ok) expect(answer.reason).toContain('Playdeck has paid for all');
    });

    it('stops for everyone once the day total is reached', async () => {
        const { stub } = node();
        const s = new Sponsor(SPONSOR, buildBasicAccountSigner(TEST_KEY), stub, () => Date.UTC(2026, 10, 22, 9), { perCaller: 2, total: 3 }, record());
        expect((await s.sponsor(call())).ok).toBe(true);
        expect((await s.sponsor(call())).ok).toBe(true);
        expect((await s.sponsor(otherCall())).ok).toBe(true);
        const answer = await s.sponsor(otherCall());
        expect(answer).toMatchObject({ ok: false, status: 429 });
        if (!answer.ok) expect(answer.reason).toContain('Playdeck has paid for all');
    });

    it('counts each co-signed call in the day\'s log', async () => {
        const { sponsor: s, store } = sponsor();
        expect((await s.sponsor(call())).ok).toBe(true);
        const lines = store.logs.get('gate-sponsored-2026-11-22.jsonl') ?? [];
        expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([{ day: '2026-11-22', caller: OWNER_CALLER, sender: OWNER, taken: 1, at: '2026-11-22T09:00:00.000Z' }]);
        const refused = await sponsor({ ok: false, reason: 'RejectedReceive' }, undefined, store).sponsor.sponsor(call());
        expect(refused.ok).toBe(false);
        expect(store.logs.get('gate-sponsored-2026-11-22.jsonl')).toHaveLength(1);
    });

    it('keeps the day\'s counts through a restart in the middle of the day', async () => {
        const store = new MemoryLogStore();
        const clock = { now: Date.UTC(2026, 10, 22, 9) };
        const before = sponsor(undefined, clock, store).sponsor;
        for (let i = 0; i < DAILY_PER_CALLER - 1; i += 1) expect((await before.sponsor(call())).ok).toBe(true);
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
        const limits = { perCaller: 5, total: 2 };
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
        for (let i = 0; i < DAILY_PER_CALLER; i += 1) expect((await s.sponsor(call())).ok).toBe(true);
        expect(await s.sponsor(call())).toMatchObject({ ok: false, status: 429 });
        clock.now = Date.UTC(2026, 10, 23, 0, 5);
        expect((await s.sponsor(call())).ok).toBe(true);
        const restarted = sponsor(undefined, clock, store).sponsor;
        await restarted.load();
        for (let i = 1; i < DAILY_PER_CALLER; i += 1) expect((await restarted.sponsor(call())).ok).toBe(true);
        expect(await restarted.sponsor(call())).toMatchObject({ ok: false, status: 429 });
        expect(store.logs.get('gate-sponsored-2026-11-22.jsonl')).toHaveLength(DAILY_PER_CALLER);
        expect(store.logs.get('gate-sponsored-2026-11-23.jsonl')).toHaveLength(DAILY_PER_CALLER);
    });

    it('lets only one of two calls racing for the last slot through', async () => {
        const store = new MemoryLogStore();
        // A slow node, so both calls pass the early count before either has taken its slot.
        const slow: SponsorNode = {
            nextNonce: async () => 7n,
            dryRun: () => new Promise((done) => setTimeout(() => done({ ok: true, usedEnergy: 3_100n }), 20)),
        };
        const s = new Sponsor(SPONSOR, buildBasicAccountSigner(TEST_KEY), slow, () => Date.UTC(2026, 10, 22, 9), { perCaller: 3, total: 1 }, record(store));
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
        const s = new Sponsor(SPONSOR, failing, stub, () => Date.UTC(2026, 10, 22, 9), { perCaller: 1, total: 1 }, record(store));
        await expect(s.sponsor(call())).rejects.toThrow('the key could not sign');
        const counted = (store.logs.get('gate-sponsored-2026-11-22.jsonl') ?? []).map((line) => (JSON.parse(line) as { taken: number }).taken);
        expect(counted).toEqual([1, -1]);
        const again = new Sponsor(SPONSOR, buildBasicAccountSigner(TEST_KEY), stub, () => Date.UTC(2026, 10, 22, 9), { perCaller: 1, total: 1 }, record(store));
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

        it('is co-signed after the caller has spent its free calls, while other calls of that caller are refused', async () => {
            const { sponsor: s, store } = sponsor();
            for (let i = 0; i < DAILY_PER_CALLER; i += 1) expect((await s.sponsor(call())).ok).toBe(true);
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
            // Neither revoke is written down: the day's log holds the owner calls alone.
            expect(lines(store)).toEqual(calls(store));
            expect(calls(store)).toHaveLength(DAILY_PER_CALLER);
        });

        it('is co-signed after all callers together have spent the day\'s total, while other calls are refused', async () => {
            const store = new MemoryLogStore();
            const { stub } = node();
            const s = new Sponsor(SPONSOR, buildBasicAccountSigner(TEST_KEY), stub, () => Date.UTC(2026, 10, 22, 9), { perCaller: 5, total: 2 }, record(store));
            expect((await s.sponsor(call())).ok).toBe(true);
            expect((await s.sponsor(call({ sender: OTHER }))).ok).toBe(true);
            const refused = await s.sponsor(call({ sender: OTHER }));
            expect(refused).toMatchObject({ ok: false, status: 429 });
            if (!refused.ok) expect(refused.reason).toContain('Playdeck has paid for all the transactions');

            expect((await s.sponsor(revokeAgent({ sender: OTHER }))).ok).toBe(true);
            expect((await s.sponsor(revokeKey({ sender: OTHER }))).ok).toBe(true);
            expect(calls(store)).toHaveLength(2);
        });

        it('is never refused on a count: every revoke of one sender in a day is co-signed, and none is written down', async () => {
            const { sponsor: s, store, asked } = sponsor();
            for (let i = 0; i < 3 * DAILY_PER_CALLER; i += 1) expect((await s.sponsor(i % 2 === 0 ? revokeAgent() : revokeKey())).ok).toBe(true);
            // Each one was still dry-run as its sender.
            expect(asked).toHaveLength(3 * DAILY_PER_CALLER);
            expect(lines(store)).toEqual([]);
        });

        it('cannot be spent for its owner by anyone asking for revokes that name the owner as sender', async () => {
            // The API passes on a revoke naming any sender before that sender's key is bound, and the co-signed call
            // waits for the sender's own signature; so a stranger can ask as often as they like, naming the owner.
            const { sponsor: s, store } = sponsor();
            for (let i = 0; i < 100; i += 1) expect((await s.sponsor(revokeAgent({ caller: OTHER_CALLER }))).ok).toBe(true);
            const owners = await s.sponsor(revokeAgent());
            expect(owners.ok).toBe(true);
            // Nor did they spend any of the owner's free calls.
            for (let i = 0; i < DAILY_PER_CALLER; i += 1) expect((await s.sponsor(call())).ok).toBe(true);
            expect(await s.sponsor(call())).toMatchObject({ ok: false, status: 429 });
            expect(revokes(store)).toEqual([]);
        });

        it('reads lines written while revokes were counted on a budget of their own, and counts them for nothing', async () => {
            const store = new MemoryLogStore();
            const old = (sender: string) => JSON.stringify({ day: '2026-11-22', sender, taken: 1, at: '2026-11-22T08:00:00.000Z', budget: 'revoke' });
            for (let i = 0; i < 5; i += 1) await store.append('gate-sponsored-2026-11-22.jsonl', old(OWNER));
            await store.append('gate-sponsored-2026-11-22.jsonl', old(OTHER));
            const { stub } = node();
            const s = new Sponsor(SPONSOR, buildBasicAccountSigner(TEST_KEY), stub, () => Date.UTC(2026, 10, 22, 9), { perCaller: 1, total: 2 }, record(store));
            await s.load();
            expect((await s.sponsor(revokeAgent())).ok).toBe(true);
            expect((await s.sponsor(call())).ok).toBe(true);
            expect((await s.sponsor(otherCall())).ok).toBe(true);
            expect(await s.sponsor(otherCall())).toMatchObject({ ok: false, status: 429 });
        });

        it('goes through while calls race for the day\'s last slot', async () => {
            const store = new MemoryLogStore();
            const slow: SponsorNode = {
                nextNonce: async () => 7n,
                dryRun: () => new Promise((done) => setTimeout(() => done({ ok: true, usedEnergy: 3_100n }), 20)),
            };
            const s = new Sponsor(SPONSOR, buildBasicAccountSigner(TEST_KEY), slow, () => Date.UTC(2026, 10, 22, 9), { perCaller: 3, total: 1 }, record(store));
            const [first, revoke, second] = await Promise.all([s.sponsor(call()), s.sponsor(revokeAgent({ sender: OTHER })), s.sponsor(call({ sender: OTHER }))]);
            expect(first.ok).toBe(true);
            expect(revoke.ok).toBe(true);
            expect(second).toMatchObject({ ok: false, status: 429 });
            expect(calls(store)).toHaveLength(1);
        });

        it('is co-signed while the day\'s log cannot be read, when every other call is refused', async () => {
            const { sponsor: s, store } = sponsor();
            store.failReads = true;
            expect(await s.sponsor(call())).toMatchObject({ ok: false, status: 503 });
            for (let i = 0; i <= DAILY_PER_CALLER; i += 1) expect((await s.sponsor(revokeAgent())).ok).toBe(true);
            expect((await s.sponsor(revokeKey())).ok).toBe(true);
            expect(lines(store)).toEqual([]);
        });

        it('is co-signed while the day\'s log cannot be written to, when every other call is refused', async () => {
            const { sponsor: s, store } = sponsor();
            store.failAppends = true;
            expect(await s.sponsor(call())).toMatchObject({ ok: false, status: 503 });
            expect((await s.sponsor(revokeAgent())).ok).toBe(true);
            store.failAppends = false;
            expect((await s.sponsor(revokeAgent())).ok).toBe(true);
            expect(lines(store)).toEqual([]);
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

        it('takes no slot, so a signing that fails writes nothing', async () => {
            const store = new MemoryLogStore();
            const failing: AccountSigner = {
                getSignatureCount: () => 1n,
                sign: async () => {
                    throw new Error('the key could not sign');
                },
            };
            const s = new Sponsor(SPONSOR, failing, node().stub, () => Date.UTC(2026, 10, 22, 9), LIMITS, record(store));
            await expect(s.sponsor(revokeAgent())).rejects.toThrow('the key could not sign');
            expect(lines(store)).toEqual([]);
        });
    });

    it('reads a call as the API passes it on, and nothing else', () => {
        const body = {
            caller: OWNER_CALLER,
            sender: OWNER,
            network: 'testnet',
            call: { contract_address: { index: 12802, subindex: 0 }, receive_name: 'CIS-8004.revoke', parameter_hex: '0a0b', suggested_energy: 4000 },
        };
        expect(parseSponsorCall(body)).toEqual({ caller: OWNER_CALLER, sender: OWNER, contract: { index: 12802n, subindex: 0n }, receiveName: 'CIS-8004.revoke', parameterHex: '0a0b', energy: 4000n });
        // A request without its caller is refused, never counted on some caller everyone shares.
        const { caller: _caller, ...uncalled } = body;
        expect(parseSponsorCall(uncalled)).toBe('the request names no caller');
        for (const caller of ['', 'A1'.repeat(32), '3c000ac7-9ca4-493c-8d8e-89cdc5d45b60', 'a1'.repeat(31), 7]) {
            expect(parseSponsorCall({ ...body, caller })).toBe('the request names no caller');
        }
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
    const body = JSON.stringify({ caller: OWNER_CALLER, sender: OWNER, call: { contract_address: { index: 12802, subindex: 0 }, receive_name: 'CIS-8004.register', parameter_hex: '00', suggested_energy: 5000 } });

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

    it('refuses a request that names no caller, without asking the sponsor', async () => {
        const headers = { 'X-Gate-Key': GATE_KEY, 'Content-Type': 'application/json' };
        const { caller: _caller, ...uncalled } = JSON.parse(body) as Record<string, unknown>;
        const { app, asked } = gate({ ok: true, sponsor: SPONSOR, transaction: '{}', expiry: '1' });
        const answer = await app.request('/internal/sponsor', { method: 'POST', body: JSON.stringify(uncalled), headers });
        expect(answer.status).toBe(400);
        expect(await answer.json()).toEqual({ sponsored: false, reason: 'the request names no caller' });
        expect(asked).toHaveLength(0);
    });
});

describe('the escrow of Playdeck Market', () => {
    const ESCROW = { index: 13001n, subindex: 0n };
    const escrowCall = (receiveName: string, overrides: Partial<SponsorCall> = {}): SponsorCall =>
        call({ contract: ESCROW, receiveName, parameterHex: '0700000000000000', energy: 5_000n, ...overrides });

    function escrowSponsor(dryRun?: DryRun) {
        const { stub, asked } = node(dryRun);
        const store = new MemoryLogStore();
        const s = new Sponsor(SPONSOR, buildBasicAccountSigner(TEST_KEY), stub, () => Date.UTC(2026, 11, 9, 9), LIMITS, record(store), sponsoredCalls(ESCROW));
        return { sponsor: s, asked, store };
    }

    it('adds the six owner calls of the one instance named, and nothing when none is named', () => {
        expect(sponsoredCalls(undefined)).toBe(SPONSORED_CALLS);
        const calls = sponsoredCalls(ESCROW);
        expect([...(calls.get('13001,0') ?? [])].sort()).toEqual([
            'playdeck_escrow.claim',
            'playdeck_escrow.deliver',
            'playdeck_escrow.open',
            'playdeck_escrow.refund',
            'playdeck_escrow.reject',
            'playdeck_escrow.release',
        ]);
        expect(calls.get('12801,0')).toEqual(SPONSORED_CALLS.get('12801,0'));
        expect(calls.get('12802,0')).toEqual(SPONSORED_CALLS.get('12802,0'));
    });

    it("co-signs an open that carries the buyer's own amount, and dry-runs it with that amount", async () => {
        const { sponsor: s, asked } = escrowSponsor();
        const answer = await s.sponsor(escrowCall('playdeck_escrow.open', { amount: 40_000_000n }));
        expect(answer.ok).toBe(true);
        if (!answer.ok) return;
        expect(asked[0]?.amount).toBe(40_000_000n);
        const signable = Transaction.fromJSONString(answer.transaction, Transaction.signableFromJSON);
        const json = Transaction.toJSON(signable) as unknown as { header: { sender: string; sponsor: { account: string } }; payload: { receiveName: string; amount: bigint } };
        expect(json.header.sender).toBe(OWNER);
        expect(json.header.sponsor.account).toBe(SPONSOR);
        expect(json.payload.receiveName).toBe('playdeck_escrow.open');
        expect(BigInt(json.payload.amount)).toBe(40_000_000n);
    });

    it('co-signs a delivery, a release, a claim, a refund and a rejection, which move no CCD of the sender', async () => {
        const { sponsor: s } = escrowSponsor();
        // DeliverParams: id 7, then the file's SHA-256.
        expect((await s.sponsor(escrowCall('playdeck_escrow.deliver', { parameterHex: `0700000000000000${'ab'.repeat(32)}` }))).ok).toBe(true);
        expect((await s.sponsor(escrowCall('playdeck_escrow.release'))).ok).toBe(true);
        expect((await s.sponsor(escrowCall('playdeck_escrow.claim'))).ok).toBe(true);
        expect((await s.sponsor(escrowCall('playdeck_escrow.refund'))).ok).toBe(true);
        expect((await s.sponsor(escrowCall('playdeck_escrow.reject'))).ok).toBe(true);
    });

    it.each([
        ['CCD on a release', escrowCall('playdeck_escrow.release', { amount: 1n }), 'playdeck_escrow.release takes no CCD'],
        ['CCD on a refund', escrowCall('playdeck_escrow.refund', { amount: 1n }), 'takes no CCD'],
        ['CCD on a delivery', escrowCall('playdeck_escrow.deliver', { amount: 1n }), 'playdeck_escrow.deliver takes no CCD'],
        ['CCD on a claim', escrowCall('playdeck_escrow.claim', { amount: 1n }), 'playdeck_escrow.claim takes no CCD'],
        ['CCD on a rejection', escrowCall('playdeck_escrow.reject', { amount: 1n }), 'playdeck_escrow.reject takes no CCD'],
        ['a settlement, which the escrow has no entrypoint for', escrowCall('playdeck_escrow.settle'), 'playdeck_escrow.settle is not an owner call'],
        ['CCD on a registry call', call({ amount: 5n }), 'CIS-8004.register takes no CCD'],
        ['a read of the escrow', escrowCall('playdeck_escrow.view'), 'playdeck_escrow.view is not an owner call'],
        ['another escrow instance', escrowCall('playdeck_escrow.open', { contract: { index: 13002n, subindex: 0n }, amount: 1n }), 'only calls to the Concordium Key Registry'],
        ['too much energy', escrowCall('playdeck_escrow.open', { amount: 1n, energy: MAX_SPONSORED_ENERGY + 1n }), 'at most'],
    ])('refuses %s without asking the node', async (_name, refused, reason) => {
        const { sponsor: s, asked } = escrowSponsor();
        const answer = await s.sponsor(refused);
        expect(answer).toMatchObject({ ok: false, status: 403 });
        if (answer.ok) return;
        expect(answer.reason).toContain(reason);
        expect(asked).toHaveLength(0);
    });

    it('sponsors no escrow call while the escrow is not set', async () => {
        const answer = await sponsor().sponsor.sponsor(escrowCall('playdeck_escrow.open', { amount: 1n }));
        expect(answer).toMatchObject({ ok: false, status: 403 });
    });

    it('says the escrow, not a registry, would refuse a call that fails its dry run', async () => {
        const answer = await escrowSponsor({ ok: false, reason: 'RejectedReceive' }).sponsor.sponsor(escrowCall('playdeck_escrow.release'));
        expect(answer).toEqual({ ok: false, status: 403, reason: 'the escrow would refuse this call: RejectedReceive' });
    });

    it("counts escrow calls in the caller's free calls of the day", async () => {
        const { sponsor: s } = escrowSponsor();
        for (let i = 0; i < DAILY_PER_CALLER; i += 1) expect((await s.sponsor(escrowCall('playdeck_escrow.release'))).ok).toBe(true);
        expect(await s.sponsor(escrowCall('playdeck_escrow.open', { amount: 1n }))).toMatchObject({ ok: false, status: 429 });
    });

    it('reads the amount the API passes on, and refuses one that is not a whole number', () => {
        const body = {
            caller: OWNER_CALLER,
            sender: OWNER,
            call: { contract_address: { index: 13001, subindex: 0 }, receive_name: 'playdeck_escrow.open', parameter_hex: '00', suggested_energy: 5000, amount_micro_ccd: '40000000' },
        };
        expect(parseSponsorCall(body)).toMatchObject({ receiveName: 'playdeck_escrow.open', amount: 40_000_000n });
        for (const amount of ['-1', '1.5', 40, '', '0x10']) {
            expect(parseSponsorCall({ ...body, call: { ...body.call, amount_micro_ccd: amount } })).toBe('the call names an amount that is not a whole number of micro CCD');
        }
    });
});

describe("the sponsor's own account", () => {
    it('is the same account under every alias, and another account is not', () => {
        expect(SPONSOR_ALIAS).not.toBe(SPONSOR);
        expect(canonicalAccount(AccountAddress.fromBase58(SPONSOR_ALIAS))).toBe(canonicalAccount(AccountAddress.fromBase58(SPONSOR)));
        expect(canonicalAccount(AccountAddress.fromBase58(OWNER))).not.toBe(canonicalAccount(AccountAddress.fromBase58(SPONSOR)));
        // The alias is still a well-formed address of its own: only the account comparison catches it.
        expect(AccountAddress.toBase58(AccountAddress.fromBase58(SPONSOR_ALIAS))).toBe(SPONSOR_ALIAS);
    });

    it('is refused as the sender of every escrow call, the paying open above all', async () => {
        const store = new MemoryLogStore();
        const { stub, asked } = node();
        const s = new Sponsor(SPONSOR, buildBasicAccountSigner(TEST_KEY), stub, () => Date.UTC(2026, 11, 9, 9), LIMITS, record(store), sponsoredCalls({ index: 13001n, subindex: 0n }));
        for (const receiveName of ['open', 'deliver', 'reject', 'release', 'claim', 'refund'].map((name) => `playdeck_escrow.${name}`)) {
            for (const sender of [SPONSOR, SPONSOR_ALIAS]) {
                const answer = await s.sponsor(
                    call({ contract: { index: 13001n, subindex: 0n }, receiveName, sender, ...(receiveName === 'playdeck_escrow.open' ? { amount: 40_000_000n } : {}) })
                );
                expect(answer, `${receiveName} from ${sender}`).toMatchObject({ ok: false, status: 403, reason: 'the sponsor does not sponsor its own calls' });
            }
        }
        expect(asked).toHaveLength(0);
    });

    it('still co-signs for a sponsor that was set up by one of its aliases', async () => {
        const { stub } = node();
        const s = new Sponsor(SPONSOR_ALIAS, buildBasicAccountSigner(TEST_KEY), stub, () => Date.UTC(2026, 11, 9, 9), LIMITS, record());
        expect(await s.sponsor(call({ sender: SPONSOR }))).toMatchObject({ ok: false, reason: 'the sponsor does not sponsor its own calls' });
        expect((await s.sponsor(call())).ok).toBe(true);
    });
});

describe('the escrow amount cap', () => {
    const ESCROW = { index: 13001n, subindex: 0n };
    const open = (amount: bigint): SponsorCall => call({ contract: ESCROW, receiveName: 'playdeck_escrow.open', amount, energy: 5_000n });

    it('co-signs an open of up to 1,000 CCD and refuses one above, without asking the node', async () => {
        const { stub, asked } = node();
        const s = new Sponsor(SPONSOR, buildBasicAccountSigner(TEST_KEY), stub, () => Date.UTC(2026, 11, 9, 9), LIMITS, record(), sponsoredCalls(ESCROW));
        expect(MAX_SPONSORED_AMOUNT).toBe(1_000_000_000n);
        expect((await s.sponsor(open(MAX_SPONSORED_AMOUNT))).ok).toBe(true);
        const before = asked.length;
        expect(await s.sponsor(open(MAX_SPONSORED_AMOUNT + 1n))).toMatchObject({ ok: false, status: 403, reason: 'a sponsored escrow payment may carry at most 1000 CCD' });
        expect(asked).toHaveLength(before);
    });
});
