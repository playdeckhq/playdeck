import { randomBytes, randomUUID } from 'node:crypto';

import {
    ConcordiumGRPCWebClient,
    IdentityProviderDID,
    TransactionHash,
    VerifiablePresentationV1,
    VerificationAuditRecordV1,
    VerificationRequestV1,
    tokenAddressFromBase58,
    type ConcordiumGRPCClient,
} from '@concordium/web-sdk';

// The stand-alone check lives with the command-line tool, which is what a stranger runs. The gate uses the very
// same function, so what the gate accepts is exactly what a stranger can confirm. Imported from the source file by
// path: the gateway runs its TypeScript as it is, while the `linkgate` package (packages/agent) exports only its built
// dist, and the gateway image ships packages/agent's source for this.
import {
    OWNER_FACTS,
    OWNER_PROOF_TYPE,
    adultBornBefore,
    badgeResource,
    ownerProofPin,
    verifyOwnerProof,
    type OwnerFact,
    type OwnerProofCheck,
    type OwnerProofRecord,
} from '../../../packages/agent/src/ownerproof';
import type { AnchorChain } from './anchor';
import { NODE_PORT, NODE_URL } from './concordium';
import { setting } from './settings';
import { logStore } from './store';

// Owner facts by Concordium Verify and Access V1, with no verifier service in between: the gate builds the request
// and anchors it, the owner's wallet answers with a zero-knowledge proof, the gate checks the answer against the
// chain, anchors the audit record and keeps the whole round. What Concordium verifies: the proof, the credential
// behind it, both anchors, and who holds the badge. What the gate adds by itself: nothing a stranger must believe.
// It pays the two anchor fees and picks the nonce.

/** The oldest birth date an identity can carry. The lower end of the "adult" range, as Concordium's own builder sets it. */
const EARLIEST_BIRTH = '18000101';
/** Stands for "not anchored yet" while the gate runs the stranger's check before it pays for the record anchor. */
const NO_TRANSACTION = '0'.repeat(64);

export const ownerProofsFile = (): string => setting('GATEWAY_OWNER_PROOFS', 'gate-owner-proofs.jsonl');

export class OwnerProofError extends Error {
    constructor(
        readonly code: 'bad_request' | 'unknown_fact' | 'not_a_badge' | 'reveal_refused' | 'proof_refused',
        message: string,
        readonly check?: OwnerProofCheck
    ) {
        super(message);
    }
}

export interface OwnerProofsOptions {
    /** Writes the two anchors. The account that already anchors the gate's receipts. */
    chain: AnchorChain;
    /** Reads the chain. Tests pass their own. */
    grpc?: ConcordiumGRPCClient;
    /** The check run before the record is anchored. Tests pass their own. */
    verify?: typeof verifyOwnerProof;
    /** Clock in milliseconds. Tests pass their own. */
    now?: () => number;
    /** Names a new audit record. Tests pass their own. */
    newId?: () => string;
}

export interface StartedOwnerProof {
    badge: string;
    facts: OwnerFact[];
    /** What the owner's wallet is asked: pass it to `requestVerifiablePresentationV1` unchanged. */
    request: VerificationRequestV1.JSON;
}

export interface FinishedOwnerProof {
    record: OwnerProofRecord;
    check: OwnerProofCheck;
    /** What the owner writes on the agent's registry entry with `setMetadata`, so the badge leads to this record. */
    pin: { key: string; valueHex: string };
}

function facts(value: unknown): OwnerFact[] {
    if (!Array.isArray(value) || value.length === 0) throw new OwnerProofError('bad_request', 'name at least one fact to prove');
    const unknown = value.filter((fact) => !OWNER_FACTS.includes(fact as OwnerFact));
    if (unknown.length > 0) throw new OwnerProofError('unknown_fact', `not a fact this gate can ask for: ${unknown.map(String).join(', ')}`);
    return OWNER_FACTS.filter((fact) => value.includes(fact));
}

function badgeOf(value: unknown): string {
    if (typeof value !== 'string') throw new OwnerProofError('bad_request', 'name the badge the proof is for');
    try {
        tokenAddressFromBase58(value);
    } catch (cause) {
        throw new OwnerProofError('not_a_badge', `not a badge: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    return value;
}

export class OwnerProofs {
    private readonly chain: AnchorChain;
    private readonly grpc: ConcordiumGRPCClient;
    private readonly verify: typeof verifyOwnerProof;
    private readonly now: () => number;
    private readonly newId: () => string;

    constructor(options: OwnerProofsOptions) {
        this.chain = options.chain;
        this.grpc = options.grpc ?? new ConcordiumGRPCWebClient(NODE_URL, NODE_PORT);
        this.verify = options.verify ?? verifyOwnerProof;
        this.now = options.now ?? Date.now;
        this.newId = options.newId ?? randomUUID;
    }

    /**
     * Builds the request for the owner's wallet and anchors it. The request asks for an account credential, not an
     * identity credential: only an account credential names its account, and the account is what ties the proof
     * to the badge's owner. It never asks the wallet to reveal a value.
     */
    async start(input: { badge?: unknown; facts?: unknown }): Promise<StartedOwnerProof> {
        const badge = badgeOf(input.badge);
        const asked = facts(input.facts);
        const today = new Date(this.now());

        const providers: IdentityProviderDID[] = [];
        for await (const provider of this.grpc.getIdentityProviders()) providers.push(new IdentityProviderDID('Testnet', provider.ipIdentity));
        const claims = VerificationRequestV1.claimsBuilder()
            .addAccountClaims(providers, (build) => {
                // Built here, in UTC, and not with the builder's own minimum-age helper: that one uses the local
                // clock, and a stranger checking later would then disagree by a day about who is eighteen.
                if (asked.includes('adult')) build.addRange('dob', EARLIEST_BIRTH, adultBornBefore(today));
                if (asked.includes('eu-residence')) build.addEUResidency();
                if (asked.includes('eu-nationality')) build.addEUNationality();
            })
            .getClaims();
        // 32 random bytes: the nonce makes each request one of a kind, so an old answer cannot be sent again for it.
        const context = VerificationRequestV1.createSimpleContext(randomBytes(32), randomUUID(), badgeResource(badge), `Playdeck owner proof: ${asked.join(', ')}`);
        const transaction = await this.chain.register(VerificationRequestV1.createAnchor(context, claims, { badge }));
        const request = VerificationRequestV1.create(context, claims, TransactionHash.fromHexString(transaction));
        return { badge, facts: asked, request: request.toJSON() };
    }

    /**
     * Takes the wallet's answer, runs the check a stranger would run, and only then anchors the audit record and
     * keeps the round. Throws `proof_refused`, with the failed lines, when the answer does not hold.
     */
    async finish(input: { request?: unknown; presentation?: unknown; account?: unknown }): Promise<FinishedOwnerProof> {
        if (typeof input.account !== 'string' || typeof input.request !== 'object' || input.request === null || typeof input.presentation !== 'object' || input.presentation === null) {
            throw new OwnerProofError('bad_request', 'send the request, the presentation and the account that proved');
        }
        const requestJson = input.request as VerificationRequestV1.JSON;
        const presentationJson = input.presentation as VerifiablePresentationV1.JSON;
        let request: VerificationRequestV1.Type;
        let presentation: VerifiablePresentationV1.Type;
        try {
            request = VerificationRequestV1.fromJSON(requestJson);
            presentation = VerifiablePresentationV1.fromJSON(presentationJson);
        } catch (cause) {
            throw new OwnerProofError('bad_request', `the request or the presentation cannot be read: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
        const statements = [
            ...request.subjectClaims.flatMap((claim) => claim.statements),
            ...presentation.verifiableCredential.flatMap((credential) => credential.credentialSubject.statement),
        ];
        // Privacy rule of this product: a proof shows that a fact holds, never the value. A record with a revealed
        // attribute would put the owner's personal data in a public file, so it is refused before anything is kept.
        if (statements.some((statement) => statement.type !== 'AttributeInRange' && statement.type !== 'AttributeInSet')) {
            throw new OwnerProofError('reveal_refused', 'a proof that reveals a value, or excludes one, is not kept');
        }
        const resource = request.context.given.find((entry) => entry.label === 'ResourceID')?.context;
        const badge = typeof resource === 'string' ? resource.slice(resource.lastIndexOf(':') + 1) : '';

        const record: OwnerProofRecord = {
            type: OWNER_PROOF_TYPE,
            version: 1,
            network: 'testnet',
            badge,
            account: input.account,
            proves: [],
            created: new Date(this.now()).toISOString(),
            recordId: this.newId(),
            request: request.toJSON(),
            presentation: presentation.toJSON(),
            anchors: { request: String(request.transactionRef), record: NO_TRANSACTION },
        };
        const before = await this.verify(record, this.grpc);
        record.proves = before.proves;
        const failed = before.lines.filter((line) => !line.ok && line.id !== 'record_anchored' && line.id !== 'facts_proved');
        if (failed.length > 0 || before.proves.length === 0) {
            throw new OwnerProofError('proof_refused', failed[0]?.detail ?? 'the statements prove none of the facts this gate knows', before);
        }

        const audit = VerificationAuditRecordV1.create(record.recordId, request, presentation);
        record.anchors.record = await this.chain.register(VerificationAuditRecordV1.createAnchor(audit, { badge }));
        const check = await this.verify(record, this.grpc);
        if (!check.ok) throw new OwnerProofError('proof_refused', check.lines.find((line) => !line.ok)?.detail ?? 'the record does not check out', check);
        // If this write fails the record is anchored all the same and the caller still gets it: the API keeps the
        // copy that is served. This log is the gate's own trail of what it anchored.
        await logStore().append(ownerProofsFile(), JSON.stringify(record));
        return { record, check, pin: ownerProofPin(record) };
    }
}

export interface OwnerProofAnswer {
    status: 200 | 400 | 422 | 502;
    body: unknown;
}

/** The two steps as the gateway's routes answer them: JSON in, a status and JSON out. */
export function ownerProofHandlers(proofs: OwnerProofs): Record<'start' | 'finish', (body: unknown) => Promise<OwnerProofAnswer>> {
    const answer = async (run: () => Promise<unknown>): Promise<OwnerProofAnswer> => {
        try {
            return { status: 200, body: await run() };
        } catch (cause) {
            if (cause instanceof OwnerProofError) {
                const status = cause.code === 'proof_refused' ? 422 : 400;
                return { status, body: { error: cause.code, detail: cause.message, ...(cause.check === undefined ? {} : { check: cause.check }) } };
            }
            // Anything else is the node or the anchor account failing, not the caller's doing.
            return { status: 502, body: { error: 'concordium_unreachable', detail: cause instanceof Error ? cause.message : String(cause) } };
        }
    };
    const object = (body: unknown): Record<string, unknown> => (typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {});
    return {
        start: (body) => answer(() => proofs.start(object(body))),
        finish: (body) => answer(() => proofs.finish(object(body))),
    };
}
