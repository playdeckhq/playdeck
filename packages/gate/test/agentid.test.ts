import { signSolanaRequest } from '@linkgate/core';
import { ed25519 } from '@noble/curves/ed25519.js';
import { beforeEach, describe, expect, it } from 'vitest';

import type { AgentIdLookup, AgentIdPerson, DoorRule, GateOptions, GateReceipt } from '../src/types';
import { AGENT_ID_DOCS_URL, AGENT_ID_RESTS_ON, guard, refusalResponse, verifyRequest } from '../src/web';
import { ETH_ACCOUNT, ETH_BADGE, ethCall, FakeRegistry, NOW, OTHER_ETH_ACCOUNT, SOLANA_CHAIN } from './fixtures';

const HOLDER = '0x1111111111111111111111111111111111111111';
const OTHER_HOLDER = '0x2222222222222222222222222222222222222222';
const LEDGER = '0x00000000000000000000000000000000000000Aa';

const person = (overrides: Partial<AgentIdPerson> = {}): AgentIdPerson => ({
    owner: HOLDER,
    key: ETH_ACCOUNT.address,
    chain: 'eip155:56',
    ledger: LEDGER,
    credential: 'agent-id',
    ...overrides,
});

let registry: FakeRegistry;
let written: GateReceipt[];
let lookedUp: string[];

beforeEach(() => {
    registry = new FakeRegistry();
    written = [];
    lookedUp = [];
});

/** A gate with the Agent ID lane open, whose ledger answers `found` for every key. */
function gate(rule: DoorRule | null, found: AgentIdPerson | null | 'down', extra: Partial<GateOptions> = {}): GateOptions {
    const agentId: AgentIdLookup = async (key) => {
        lookedUp.push(key);
        if (found === 'down') throw new Error('no answer from the chain');
        return found;
    };
    return {
        network: 'testnet',
        reader: registry,
        now: NOW,
        ...(rule === null ? {} : { door: () => rule }),
        lanes: { agentId },
        receipts: { write: async (receipt) => void written.push(receipt) },
        ...extra,
    };
}

/** A request signed with the agent's own key that shows no badge. */
const unbadged = (): Promise<Request> => ethCall({ badge: null });

async function refused(request: Request, options: GateOptions): Promise<{ status: number; body: Record<string, unknown> }> {
    const verdict = await verifyRequest(request, options);
    if (verdict.allowed) throw new Error('the caller was let in');
    const response = refusalResponse(verdict, request, options);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe('the Agent ID lane', () => {
    it('lets in a key an Agent ID holder stands behind, and the receipt says what that rests on', async () => {
        const verdict = await verifyRequest(await unbadged(), gate(null, person()));
        expect(verdict).toEqual({ allowed: true, level: 'agent-id', person: person() });
        // The address is the one recovered from the signature, in lower case.
        expect(lookedUp).toEqual([ETH_ACCOUNT.address.toLowerCase()]);
        expect(written).toHaveLength(1);
        expect(written[0]).toMatchObject({
            allowed: true,
            error: null,
            badge: null,
            // A Concordium account is named only for a caller that showed one.
            ownerAccount: null,
            level: 'agent-id',
            person: { owner: HOLDER, key: ETH_ACCOUNT.address, chain: 'eip155:56', ledger: LEDGER, restsOn: 'Agent ID (one per user, non-transferable), read from BNB Chain' },
        });
        expect(written[0]?.door).toBeUndefined();
    });

    it('never calls a test stand-in an Agent ID', async () => {
        const standIn = person({ chain: 'eip155:97', credential: 'test-stand-in' });
        await verifyRequest(await unbadged(), gate({ level: 'anyone' }, standIn));
        expect(written[0]?.person?.restsOn).toBe(AGENT_ID_RESTS_ON['test-stand-in']);
        expect(written[0]?.person?.restsOn).not.toContain('one per user');
        expect(written[0]?.door).toEqual({ level: 'anyone', basis: 'Agent ID stand-in read from the BNB Chain test network' });
    });

    it('turns away a key nobody stands behind, and says how a holder binds it', async () => {
        const { status, body } = await refused(await unbadged(), gate(null, null));
        expect(status).toBe(401);
        expect(body.error).toBe('agent_id_not_bound');
        expect(body.agentId).toMatchObject({ how: AGENT_ID_DOCS_URL });
        expect(written[0]).toMatchObject({ allowed: false, error: 'agent_id_not_bound', level: 'agent-id' });
        expect(written[0]?.person).toBeUndefined();
    });

    it('refuses when the chain cannot be read, even where the gate stays open during a registry outage', async () => {
        const verdict = await verifyRequest(await unbadged(), gate(null, 'down', { onRegistryError: 'allow-unverified' }));
        expect(verdict).toMatchObject({ allowed: false, status: 503, error: 'verification_unavailable', detail: 'ledger not read: no answer from the chain' });
        expect(written[0]).toMatchObject({ allowed: false, level: 'agent-id' });
    });

    it('checks the signature before it asks the ledger', async () => {
        // The signature covers the address asked for, so the same headers on another address do not hold.
        const tampered = new Request('https://api.example.com/v1/other', await unbadged());
        const verdict = await verifyRequest(tampered, gate(null, person()));
        expect(verdict).toMatchObject({ allowed: false, status: 401 });
        expect(lookedUp).toEqual([]);
    });

    it('is closed unless the gate was given a ledger to read', async () => {
        const verdict = await verifyRequest(await unbadged(), { network: 'testnet', reader: registry, now: NOW });
        expect(verdict).toMatchObject({ allowed: false, error: 'badge_header_missing' });
    });

    it('keeps a caller that shows a badge on the badge path', async () => {
        const verdict = await verifyRequest(await ethCall(), gate(null, person({ owner: OTHER_HOLDER })));
        expect(verdict).toMatchObject({ allowed: true, level: 'verified', agent: { badge: ETH_BADGE } });
        expect(lookedUp).toEqual([]);
    });

    it('does not take a key of another kind', async () => {
        const seed = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
        const signed = await signSolanaRequest(
            new Request('https://api.example.com/v1/report?week=47'),
            { chain: SOLANA_CHAIN, publicKey: ed25519.getPublicKey(seed), sign: (message) => ed25519.sign(message, seed) },
            { now: NOW }
        );
        const verdict = await verifyRequest(signed, gate(null, person()));
        expect(verdict).toMatchObject({ allowed: false, error: 'badge_header_missing' });
        expect(lookedUp).toEqual([]);
    });

    it('counts by the person, not by the key', async () => {
        const options = gate(null, person(), { limitPerOwner: { requests: 1, perSeconds: 60 } });
        expect((await verifyRequest(await unbadged(), options)).allowed).toBe(true);
        const second = await verifyRequest(await ethCall({ badge: null, account: OTHER_ETH_ACCOUNT }), options);
        expect(second).toMatchObject({ allowed: false, status: 429, error: 'rate_limited' });
    });

    it('honours a deny list that names the holder, whatever the casing', async () => {
        const verdict = await verifyRequest(await unbadged(), gate(null, person(), { denyOwners: [HOLDER.toUpperCase().replace('0X', '0x')] }));
        expect(verdict).toMatchObject({ allowed: false, status: 403, error: 'owner_denied' });
        expect(written[0]?.person?.owner).toBe(HOLDER);
    });

    it('hands the adapter the person, and no verified agent', async () => {
        const admitted = await guard(await unbadged(), gate(null, person()));
        expect(admitted).toEqual({ agent: null, person: person() });
    });
});

describe('a door rule and the Agent ID lane', () => {
    it.each([
        { level: 'verified' } as DoorRule,
        { level: 'facts', facts: ['adult'] } as DoorRule,
    ])('a $level door does not take an Agent ID holder unless its owner chose to', async (rule) => {
        const { status, body } = await refused(await unbadged(), gate(rule, person()));
        expect(status).toBe(401);
        expect(body.error).toBe('agent_proof_required');
        expect(String(body.detail)).toContain('on Concordium');
        // Nothing invites the caller to a lane this door does not take, and the ledger is not even asked.
        expect(body.agentId).toBeUndefined();
        expect(lookedUp).toEqual([]);
        expect(written[0]?.door).toEqual({ level: rule.level, ...(rule.facts === undefined ? {} : { facts: rule.facts }), basis: 'asserted by the operator' });
    });

    it.each([
        { level: 'verified', agentId: true } as DoorRule,
        { level: 'facts', facts: ['adult'], agentId: true } as DoorRule,
    ])('a $level door takes one when its owner chose to, and the record never says Concordium verified it', async (rule) => {
        const verdict = await verifyRequest(await unbadged(), gate(rule, person()));
        expect(verdict).toMatchObject({ allowed: true, level: 'agent-id' });
        expect(written[0]?.door?.basis).toBe('Agent ID read from BNB Chain');
        expect(JSON.stringify(written[0])).not.toContain('verified by Concordium');
    });

    it('a door for named agents takes the holder whose address is on the list, and no other', async () => {
        const named: DoorRule = { level: 'named', named: [HOLDER.toUpperCase().replace('0X', '0x')] };
        expect((await verifyRequest(await unbadged(), gate(named, person()))).allowed).toBe(true);
        const other = await verifyRequest(await unbadged(), gate(named, person({ owner: OTHER_HOLDER })));
        expect(other).toMatchObject({ allowed: false, status: 403, error: 'owner_denied' });
    });

    it('tells an unbound caller of a door that takes Agent ID holders how to get in', async () => {
        const { body } = await refused(await unbadged(), gate({ level: 'verified', agentId: true }, null));
        expect(body.error).toBe('agent_id_not_bound');
        expect(body.door).toMatchObject({ level: 'verified' });
        expect(body.agentId).toBeDefined();
    });
});
