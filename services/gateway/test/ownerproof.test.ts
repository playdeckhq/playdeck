import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { VerificationAuditRecordV1, VerificationRequestV1, type ConcordiumGRPCClient } from '@concordium/web-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { adultBornBefore, badgeResource, verifyOwnerProof, type OwnerProofRecord } from '../../../packages/agent/src/ownerproof';
import { recordedNode, TESTNET_PROVER, testnetRecord } from '../../../packages/agent/test/ownerproof-node';
import type { AnchorChain } from '../src/anchor';
import { OwnerProofError, OwnerProofs, ownerProofHandlers } from '../src/ownerproof';

const BADGE = 'JyP9YKdMU6vqcwZE7jxPm';
const NOW = (): number => Date.parse('2026-11-22T10:00:00.000Z');

/** A chain held in memory. It hands out the transaction hashes it is given, in order, for what is registered. */
class FakeChain implements AnchorChain {
    data: Uint8Array[] = [];

    constructor(private readonly transactions: string[]) {}

    async register(data: Uint8Array): Promise<string> {
        this.data.push(data);
        return this.transactions[this.data.length - 1] ?? 'f'.repeat(64);
    }

    async registered(): Promise<Uint8Array | null> {
        return null;
    }
}

/** A node that only lists identity providers, which is all that starting a proof reads. */
function providers(...indexes: number[]): ConcordiumGRPCClient {
    const node = {
        async *getIdentityProviders() {
            for (const ipIdentity of indexes) yield { ipIdentity };
        },
    };
    return node as unknown as ConcordiumGRPCClient;
}

/** The gate replaying the round recorded on testnet: same record id, same anchor transaction, same node answers. */
function replay(holdsBadge = true) {
    const record = testnetRecord();
    const chain = new FakeChain([record.anchors.record]);
    const proofs = new OwnerProofs({
        chain,
        grpc: recordedNode(),
        now: NOW,
        newId: () => record.recordId,
        verify: (value, node, options) => verifyOwnerProof(value, node, { ...options, holdsBadge: async () => holdsBadge, now: NOW }),
    });
    return { record, chain, proofs };
}

let previous: string | undefined;
let log: string;

beforeEach(async () => {
    previous = process.env['GATEWAY_OWNER_PROOFS'];
    log = join(await mkdtemp(join(tmpdir(), 'owner-proofs-')), 'owner-proofs.jsonl');
    process.env['GATEWAY_OWNER_PROOFS'] = log;
});

afterEach(() => {
    if (previous === undefined) delete process.env['GATEWAY_OWNER_PROOFS'];
    else process.env['GATEWAY_OWNER_PROOFS'] = previous;
});

describe('starting an owner proof', () => {
    it('asks for an account credential, names the badge, reveals nothing and anchors the request', async () => {
        const chain = new FakeChain(['a'.repeat(64)]);
        const started = await new OwnerProofs({ chain, grpc: providers(0, 1), now: NOW }).start({ badge: BADGE, facts: ['eu-nationality', 'adult'] });

        expect(started.facts).toEqual(['adult', 'eu-nationality']);
        expect(started.request.transactionRef).toBe('a'.repeat(64));
        expect(started.request.context.given).toContainEqual({ label: 'ResourceID', context: badgeResource(BADGE) });
        expect(started.request.context.requested).toEqual(['BlockHash']);
        const [claims] = started.request.subjectClaims;
        expect(claims?.source).toEqual(['accountCredential']);
        expect(claims?.issuers).toEqual(['did:ccd:testnet:idp:0', 'did:ccd:testnet:idp:1']);
        expect(claims?.statements.map((statement) => `${statement.type}:${statement.attributeTag}`)).toEqual(['AttributeInRange:dob', 'AttributeInSet:nationality']);
        expect(claims?.statements[0]).toMatchObject({ lower: '18000101', upper: adultBornBefore(new Date(NOW())) });

        const request = VerificationRequestV1.fromJSON(started.request);
        const anchor = VerificationRequestV1.decodeAnchor(chain.data[0] ?? new Uint8Array());
        expect(anchor.type).toBe('CCDVRA');
        expect(Buffer.from(anchor.hash).toString('hex')).toBe(Buffer.from(VerificationRequestV1.computeAnchorHash(request.context, request.subjectClaims)).toString('hex'));
        expect(anchor.public).toEqual({ badge: BADGE });
    });

    it('makes each request one of a kind', async () => {
        const proofs = new OwnerProofs({ chain: new FakeChain([]), grpc: providers(0), now: NOW });
        const nonce = async () => (await proofs.start({ badge: BADGE, facts: ['adult'] })).request.context.given.find((entry) => entry.label === 'Nonce')?.context;
        expect(await nonce()).not.toBe(await nonce());
    });

    it('turns away a fact it does not know, no fact at all, and what is not a badge, before anything is anchored', async () => {
        const chain = new FakeChain([]);
        const proofs = new OwnerProofs({ chain, grpc: providers(0), now: NOW });
        await expect(proofs.start({ badge: BADGE, facts: ['adult', 'date-of-birth'] })).rejects.toMatchObject({ code: 'unknown_fact' });
        await expect(proofs.start({ badge: BADGE, facts: [] })).rejects.toMatchObject({ code: 'bad_request' });
        await expect(proofs.start({ badge: 'not a badge', facts: ['adult'] })).rejects.toMatchObject({ code: 'not_a_badge' });
        expect(chain.data).toEqual([]);
    });
});

describe('finishing an owner proof', () => {
    it('checks the answer, anchors the audit record, keeps the round and names the pin', async () => {
        const { record, chain, proofs } = replay();
        const finished = await proofs.finish({ request: record.request, presentation: record.presentation, account: TESTNET_PROVER });

        expect(finished.check.ok).toBe(true);
        expect(finished.record).toMatchObject({ type: 'concordium-owner-proof', badge: BADGE, account: TESTNET_PROVER, proves: ['adult', 'eu-nationality'], anchors: record.anchors });
        expect(finished.pin.valueHex.startsWith(record.anchors.record)).toBe(true);

        const audit = VerificationAuditRecordV1.fromJSON({ type: 'ConcordiumVerificationAuditRecord', version: 1, id: record.recordId, request: record.request, presentation: record.presentation });
        const anchor = VerificationAuditRecordV1.decodeAnchor(chain.data[0] ?? new Uint8Array());
        expect(anchor.type).toBe('CCDVAA');
        expect(Buffer.from(anchor.hash).toString('hex')).toBe(Buffer.from(VerificationAuditRecordV1.computeAnchorHash(audit)).toString('hex'));

        const kept = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as OwnerProofRecord);
        expect(kept).toEqual([finished.record]);
        expect(JSON.stringify(kept)).not.toContain('19700101');
    });

    it('anchors nothing and keeps nothing when the account that proved does not hold the badge', async () => {
        const { record, chain, proofs } = replay(false);
        const refused = await proofs.finish({ request: record.request, presentation: record.presentation, account: TESTNET_PROVER }).catch((cause: unknown) => cause);
        expect(refused).toBeInstanceOf(OwnerProofError);
        expect(refused).toMatchObject({ code: 'proof_refused' });
        expect((refused as OwnerProofError).check?.lines.filter((line) => !line.ok).map((line) => line.id)).toContain('owner_credential');
        expect(chain.data).toEqual([]);
        await expect(readFile(log, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('refuses a proof that reveals a value, before any check', async () => {
        const { record, chain, proofs } = replay();
        const statements = record.request.subjectClaims[0]?.statements ?? [];
        statements.push({ type: 'RevealAttribute', attributeTag: 'firstName' });
        await expect(proofs.finish({ request: record.request, presentation: record.presentation, account: TESTNET_PROVER })).rejects.toMatchObject({ code: 'reveal_refused' });
        expect(chain.data).toEqual([]);
    });
});

describe('the two routes', () => {
    it('answer 200 with the result, 422 with the failed check, 400 for a bad body and 502 when Concordium is down', async () => {
        const { record, proofs } = replay();
        const routes = ownerProofHandlers(proofs);
        expect((await routes.finish({ request: record.request, presentation: record.presentation, account: TESTNET_PROVER })).status).toBe(200);
        expect(await routes.finish(null)).toMatchObject({ status: 400, body: { error: 'bad_request' } });

        const refusing = ownerProofHandlers(replay(false).proofs);
        expect(await refusing.finish({ request: record.request, presentation: record.presentation, account: TESTNET_PROVER })).toMatchObject({ status: 422, body: { error: 'proof_refused', check: { ok: false } } });

        const down = { register: async () => Promise.reject(new Error('no node')), registered: async () => null };
        const unreachable = ownerProofHandlers(new OwnerProofs({ chain: down, grpc: providers(0), now: NOW }));
        expect(await unreachable.start({ badge: BADGE, facts: ['adult'] })).toMatchObject({ status: 502, body: { error: 'concordium_unreachable' } });
    });
});
