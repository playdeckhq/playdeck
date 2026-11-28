import { describe, expect, it } from 'vitest';

import { adultBornBefore, badgeResource, factsOf, ownerProofPin, parseOwnerProof, verifyOwnerProof, type OwnerProofCheck, type ProofCheckId } from '../src';
import { recordedNode, TESTNET_PROVER, testnetRecord, type NodeOptions } from './ownerproof-node';

const EU = ['DK', 'DE', 'FR'];
const holds = async (): Promise<boolean> => true;
const failed = (check: OwnerProofCheck): ProofCheckId[] => check.lines.filter((line) => !line.ok).map((line) => line.id);
const verify = (record: unknown, node: NodeOptions = {}, holdsBadge = holds): Promise<OwnerProofCheck> =>
    verifyOwnerProof(record, recordedNode(node), { holdsBadge, now: () => Date.parse('2026-11-22T00:00:00Z') });

describe('the facts a statement proves', () => {
    const on = new Date('2026-11-22T10:00:00Z');

    it('counts a birth-date range as "adult" only when it shuts out everyone under eighteen on that day', () => {
        expect(adultBornBefore(on)).toBe('20081123');
        expect(factsOf([{ type: 'AttributeInRange', attributeTag: 'dob', lower: '18000101', upper: '20081123' }], on)).toEqual(['adult']);
        expect(factsOf([{ type: 'AttributeInRange', attributeTag: 'dob', lower: '18000101', upper: '20081124' }], on)).toEqual([]);
        expect(factsOf([{ type: 'AttributeInRange', attributeTag: 'idDocExpiresAt', lower: '18000101', upper: '20081123' }], on)).toEqual([]);
    });

    it('counts a country set only when every country in it is in the EU', () => {
        expect(factsOf([{ type: 'AttributeInSet', attributeTag: 'nationality', set: EU }], on)).toEqual(['eu-nationality']);
        expect(factsOf([{ type: 'AttributeInSet', attributeTag: 'countryOfResidence', set: EU }], on)).toEqual(['eu-residence']);
        expect(factsOf([{ type: 'AttributeInSet', attributeTag: 'nationality', set: [...EU, 'US'] }], on)).toEqual([]);
        expect(factsOf([{ type: 'AttributeInSet', attributeTag: 'nationality', set: [] }], on)).toEqual([]);
        expect(factsOf([{ type: 'AttributeNotInSet', attributeTag: 'nationality', set: EU }], on)).toEqual([]);
    });
});

describe('reading a record', () => {
    it('turns away what is not an owner proof', () => {
        expect(() => parseOwnerProof(null)).toThrow('JSON object');
        expect(() => parseOwnerProof({ ...testnetRecord(), type: 'concordium-x402-buyer-proof' })).toThrow('not a concordium-owner-proof');
        expect(() => parseOwnerProof({ ...testnetRecord(), network: 'mainnet' })).toThrow('only testnet');
        expect(() => parseOwnerProof({ ...testnetRecord(), anchors: {} })).toThrow('anchor transactions');
    });

    it('drops fact names it does not know', () => {
        expect(parseOwnerProof({ ...testnetRecord(), proves: ['adult', 'rich'] }).proves).toEqual(['adult']);
    });
});

describe('checking an owner proof against the node', () => {
    it('passes every line for the round made on testnet, and reads the facts from the statements', async () => {
        const record = testnetRecord();
        const check = await verify(record);
        expect(failed(check)).toEqual([]);
        expect(check).toMatchObject({ ok: true, badge: record.badge, account: TESTNET_PROVER, proves: ['adult', 'eu-nationality'], checkedAt: '2026-11-22T00:00:00.000Z' });
        expect(check.provedOn).toBe('2026-11-21T20:19:10.623Z');
        expect(record.request.context.given).toContainEqual({ label: 'ResourceID', context: badgeResource(record.badge) });
    });

    it('keeps no value of the owner: the record holds statements and proofs only', () => {
        const text = JSON.stringify(testnetRecord());
        expect(text).not.toContain('19700101');
        expect(text).not.toContain('RevealAttribute');
    });

    it('fails when the account that proved does not hold the badge', async () => {
        expect(failed(await verify(testnetRecord(), {}, async () => false))).toEqual(['owner_credential']);
    });

    it('fails when the record names another account than the credential belongs to', async () => {
        const check = await verify({ ...testnetRecord(), account: '3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s' });
        expect(failed(check)).toEqual(['owner_credential']);
    });

    it('fails when the record is carried to another badge', async () => {
        expect(failed(await verify({ ...testnetRecord(), badge: 'JyP9Yd94NWugtwMiURXqT' }))).toEqual(['badge_named']);
    });

    it('fails when the record lists a fact the statements do not carry', async () => {
        const check = await verify({ ...testnetRecord(), proves: ['adult', 'eu-residence'] });
        expect(failed(check)).toEqual(['facts_proved']);
        expect(check.proves).toEqual(['adult', 'eu-nationality']);
    });

    it('fails when a statement was changed after the proof was made', async () => {
        const record = testnetRecord();
        const [credential] = record.presentation.verifiableCredential;
        const [range] = credential?.credentialSubject.statement ?? [];
        if (range === undefined || range.type !== 'AttributeInRange') throw new Error('the recording starts with the birth-date range');
        range.upper = '19900101';
        expect(failed(await verify(record))).toEqual(['proof_valid', 'credential_active', 'record_anchored']);
    });

    it('fails on the proof itself when request and presentation were both changed to match', async () => {
        const record = testnetRecord();
        const asked = record.request.subjectClaims[0]?.statements[0];
        const proved = record.presentation.verifiableCredential[0]?.credentialSubject.statement[0];
        if (asked?.type !== 'AttributeInRange' || proved?.type !== 'AttributeInRange') throw new Error('the recording starts with the birth-date range');
        asked.upper = '19600101';
        proved.upper = '19600101';
        const check = await verify(record);
        expect(failed(check)).toEqual(['request_anchored', 'proof_valid', 'credential_active', 'record_anchored']);
        expect(check.lines.find((line) => line.id === 'proof_valid')?.detail).toContain('the credential was not valid');
    });

    it('fails when the record id was changed, because the anchored hash covers it', async () => {
        expect(failed(await verify({ ...testnetRecord(), recordId: 'another-id' }))).toEqual(['record_anchored']);
    });

    it('fails when an anchor is not on chain', async () => {
        const record = testnetRecord();
        expect(failed(await verify(record, { missing: [record.anchors.record] }))).toEqual(['record_anchored']);
        expect(failed(await verify(record, { missing: [record.anchors.request] }))).toContain('request_anchored');
    });

    it('fails when the identity credential has run out', async () => {
        expect(failed(await verify(testnetRecord(), { validTo: '202601' }))).toEqual(['credential_active']);
    });

    it('fails when the presentation answers another request', async () => {
        const record = testnetRecord();
        const nonce = record.presentation.presentationContext.given.find((entry) => entry.label === 'Nonce');
        if (nonce === undefined) throw new Error('the recording carries a nonce');
        nonce.context = '00'.repeat(32);
        expect(failed(await verify(record))).toContain('badge_named');
    });
});

describe('the pin on the registry entry', () => {
    it('is the record anchor followed by the hash the request anchor carries', () => {
        const record = testnetRecord();
        const pin = ownerProofPin(record);
        expect(pin.key).toBe('owner-proof');
        expect(pin.valueHex).toHaveLength(128);
        expect(pin.valueHex.startsWith(record.anchors.record)).toBe(true);
    });
});
