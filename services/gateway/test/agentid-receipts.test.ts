import { createHash } from 'node:crypto';

import { verifyRequest, type AgentIdPerson, type GateReceipt } from '@linkgate/gate';
import { ETH_ACCOUNT, ETH_BADGE, ethCall, FakeRegistry, NOW, OWNER } from '@linkgate/gate/testing';
import { describe, expect, it } from 'vitest';

import { doorRuleFrom } from '../src/door';
import { CHAIN_START, chainHolds, hashReceipt, type ChainedReceipt } from '../src/receipts';

const PERSON: AgentIdPerson = {
    owner: '0x1111111111111111111111111111111111111111',
    key: ETH_ACCOUNT.address.toLowerCase(),
    chain: 'eip155:56',
    ledger: '0x00000000000000000000000000000000000000aa',
    credential: 'agent-id',
};

/** The receipt the gate writes for a caller an Agent ID holder stands behind. */
async function agentIdReceipt(): Promise<GateReceipt> {
    const written: GateReceipt[] = [];
    const verdict = await verifyRequest(await ethCall({ badge: null }), {
        network: 'testnet',
        reader: new FakeRegistry(),
        now: NOW,
        lanes: { agentId: async () => PERSON },
        receipts: { write: async (receipt) => void written.push(receipt) },
    });
    expect(verdict).toMatchObject({ allowed: true, level: 'agent-id' });
    const [receipt] = written;
    if (receipt?.person === undefined) throw new Error('the gate wrote no person on the receipt');
    return receipt;
}

const chained = (receipt: GateReceipt, prev = CHAIN_START): ChainedReceipt => ({ ...receipt, prev, hash: hashReceipt(prev, receipt) });

describe('the receipt of an Agent ID caller in the hash chain', () => {
    it('is covered by its hash: no part of the person block can be changed afterwards', async () => {
        const receipt = await agentIdReceipt();
        const person = receipt.person;
        if (person === undefined) throw new Error('unreachable');
        const line = chained(receipt);
        expect(chainHolds([line])).toBe(true);
        expect(person.restsOn).toBe('Agent ID (one per user, non-transferable), read from BNB Chain');

        const edits: (typeof person)[] = [
            { ...person, owner: '0x2222222222222222222222222222222222222222' },
            { ...person, key: '0x3333333333333333333333333333333333333333' },
            { ...person, chain: 'eip155:97' },
            { ...person, ledger: '0x00000000000000000000000000000000000000bb' },
            { ...person, restsOn: 'a test stand-in for Agent ID, read from the BNB Chain test network' },
        ];
        for (const edited of edits) {
            expect(hashReceipt(CHAIN_START, { ...receipt, person: edited })).not.toBe(line.hash);
            expect(chainHolds([{ ...line, person: edited }])).toBe(false);
        }
        // Taking the block away is a change too.
        const { person: _dropped, ...without } = receipt;
        expect(hashReceipt(CHAIN_START, without)).not.toBe(line.hash);
    });

    it('leaves every line without a person hashing as it did', () => {
        const badgeLine: GateReceipt = { at: 'a', method: 'POST', path: '/p', allowed: true, error: null, badge: ETH_BADGE, ownerAccount: OWNER };
        const fields: unknown[] = [badgeLine.at, badgeLine.method, badgeLine.path, badgeLine.allowed, badgeLine.error, badgeLine.badge, badgeLine.ownerAccount];
        expect(hashReceipt(CHAIN_START, badgeLine)).toBe(createHash('sha256').update(CHAIN_START).update(JSON.stringify(fields)).digest('hex'));

        const publicLine: GateReceipt = { ...badgeLine, badge: null, ownerAccount: null, level: 'public', peer: null };
        const laneFields: unknown[] = [publicLine.at, publicLine.method, publicLine.path, publicLine.allowed, publicLine.error, null, null, 'public', null];
        expect(hashReceipt(CHAIN_START, publicLine)).toBe(createHash('sha256').update(CHAIN_START).update(JSON.stringify(laneFields)).digest('hex'));
    });

    it('chains with the lines around it', async () => {
        const first = chained({ at: 'a', method: 'POST', path: '/p', allowed: true, error: null, badge: ETH_BADGE, ownerAccount: OWNER });
        const second = chained(await agentIdReceipt(), first.hash);
        const third = chained({ at: 'c', method: 'POST', path: '/p', allowed: false, error: 'agent_proof_required', badge: null, ownerAccount: null, level: 'public', peer: null }, second.hash);
        expect(chainHolds([first, second, third])).toBe(true);
    });
});

describe("the owner's choice in the door rule the API answers", () => {
    it('is on only for a plain true', () => {
        const rule = { level: 'verified', facts: [], named: [], max_proof_age_days: 90 };
        expect(doorRuleFrom(rule)).not.toHaveProperty('agentId');
        expect(doorRuleFrom({ ...rule, agent_id: true })).toMatchObject({ level: 'verified', agentId: true });
        for (const said of [false, 'true', 1, null]) expect(doorRuleFrom({ ...rule, agent_id: said })).not.toHaveProperty('agentId');
    });
});
