import {
    AccountAddress,
    CIS2Contract,
    ConcordiumGRPCWebClient,
    CredentialRegistrationId,
    CredentialStatus,
    TransactionHash,
    VerifiablePresentationV1,
    VerificationAuditRecordV1,
    VerificationRequestV1,
    tokenAddressFromBase58,
    type ConcordiumGRPCClient,
} from '@concordium/web-sdk';

// An owner proof says: the person who owns this agent's badge proved these facts about themselves, in their own
// wallet, without showing the values. It is a Concordium Verify and Access V1 round kept whole: the request (which
// names the badge), the wallet's zero-knowledge presentation, and the two transactions that anchor them.
//
// Everything in this file is checked against a Concordium node. Nothing here asks a Playdeck server anything, so a
// stranger holding the record can run the same checks and need not take Playdeck's word for any of them.
//
// What the checks cannot say: that the fact is still true today. A proof is "proved on <date>". The credential's
// validity is read from the chain now; the facts themselves are as of the day the wallet answered.

/**
 * The facts an owner can prove. The words are the ones x402 Doctor uses in `extra.buyerProof` and in its proof
 * file (x402 issue 4182), so another team's agent that knows that list reads ours unchanged.
 */
export type OwnerFact = 'adult' | 'eu-residence' | 'eu-nationality';

export const OWNER_FACTS: readonly OwnerFact[] = ['adult', 'eu-residence', 'eu-nationality'];

export const OWNER_PROOF_TYPE = 'concordium-owner-proof';

/** Testnet only: this build has no main-network registry address to check a badge against. */
export const TESTNET_NODE = 'https://grpc.testnet.concordium.com:20000';
/** CAIP-2 name of Concordium testnet: the first 32 hex characters of its genesis block hash. */
export const TESTNET_CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
/** The CIS-8004 agent registry on testnet. A badge from any other contract is not a Concordium agent badge. */
const AGENT_REGISTRY = { index: 12802n, subindex: 0n };

/** EU member states, ISO 3166-1 alpha-2. A "set" statement proves EU residence or nationality only inside this list. */
const EU_MEMBERS: ReadonlySet<string> = new Set([
    'AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'HU',
    'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK',
]);

const ADULT_AGE = 18;

export interface OwnerProofRecord {
    type: typeof OWNER_PROOF_TYPE;
    version: 1;
    network: 'testnet';
    /** The agent the proof was made for. The request names it, so the proof cannot be carried to another agent. */
    badge: string;
    /** The Concordium account that proved, which must be the badge's owner on chain. */
    account: string;
    proves: OwnerFact[];
    created: string;
    /** The id of the Concordium audit record. It is part of what the record anchor's hash covers. */
    recordId: string;
    request: VerificationRequestV1.JSON;
    presentation: VerifiablePresentationV1.JSON;
    /** The two register-data transactions: the request (VRA) and the audit record (VAA). */
    anchors: { request: string; record: string };
}

export type ProofCheckId =
    | 'proof_valid'
    | 'credential_active'
    | 'request_anchored'
    | 'record_anchored'
    | 'owner_credential'
    | 'badge_named'
    | 'facts_proved';

export interface ProofCheckLine {
    id: ProofCheckId;
    ok: boolean;
    detail?: string;
}

export interface OwnerProofCheck {
    /** True only when every line passed. */
    ok: boolean;
    badge: string;
    account: string;
    /** The facts the presentation's statements really carry, whatever the record's own list says. */
    proves: OwnerFact[];
    /** When the audit record's anchor became final on chain. Absent when that anchor was not found. */
    provedOn?: string;
    lines: ProofCheckLine[];
    checkedAt: string;
}

export interface VerifyOwnerProofOptions {
    /** Says whether an account holds a badge. The default asks the registry contract through the node. */
    holdsBadge?: (badge: string, account: string) => Promise<boolean>;
    /** Clock in milliseconds. Tests pass their own. */
    now?: () => number;
}

/** The address a request carries as its ResourceID: the badge as a CAIP-19 asset on Concordium testnet. */
export function badgeResource(badge: string): string {
    return `${TESTNET_CAIP2}/cis-2:${badge}`;
}

const pad = (value: number): string => String(value).padStart(2, '0');

/**
 * The upper end of the birth-date range that proves "adult" on a given day, as YYYYMMDD. Concordium range
 * statements include the lower end and exclude the upper one, so "born on or before the day 18 years ago" is
 * "born before the day after it". UTC throughout: the gate and a stranger checking later must get the same day.
 */
export function adultBornBefore(on: Date): string {
    const day = new Date(Date.UTC(on.getUTCFullYear() - ADULT_AGE, on.getUTCMonth(), on.getUTCDate() + 1));
    return `${day.getUTCFullYear()}${pad(day.getUTCMonth() + 1)}${pad(day.getUTCDate())}`;
}

interface Statement {
    type: string;
    attributeTag: string;
    lower?: unknown;
    upper?: unknown;
    set?: unknown;
}

const insideEu = (set: unknown): boolean =>
    Array.isArray(set) && set.length > 0 && set.every((member) => typeof member === 'string' && EU_MEMBERS.has(member));

/**
 * The facts a list of statements proves on a given day. The record's own `proves` list is a label; this is what
 * the zero-knowledge proof was made for. A statement that is wider than the fact (an age range that lets in a
 * seventeen-year-old, a country set with one country outside the EU) proves nothing here.
 */
export function factsOf(statements: readonly Statement[], on: Date): OwnerFact[] {
    const facts = new Set<OwnerFact>();
    for (const statement of statements) {
        if (statement.type === 'AttributeInRange' && statement.attributeTag === 'dob') {
            if (typeof statement.upper === 'string' && statement.upper <= adultBornBefore(on)) facts.add('adult');
        } else if (statement.type === 'AttributeInSet' && insideEu(statement.set)) {
            if (statement.attributeTag === 'countryOfResidence') facts.add('eu-residence');
            if (statement.attributeTag === 'nationality') facts.add('eu-nationality');
        }
    }
    return OWNER_FACTS.filter((fact) => facts.has(fact));
}

function sameStatement(asked: Statement, proved: Statement): boolean {
    if (asked.type !== proved.type || asked.attributeTag !== proved.attributeTag) return false;
    if (asked.type === 'AttributeInRange') return asked.lower === proved.lower && asked.upper === proved.upper;
    // The wallet answers with the set sorted, so two sets are compared as sets.
    const askedSet = Array.isArray(asked.set) ? asked.set.map(String).sort() : [];
    const provedSet = Array.isArray(proved.set) ? proved.set.map(String).sort() : [];
    return askedSet.length === provedSet.length && askedSet.every((member, index) => member === provedSet[index]);
}

// Matches the id of an account credential in a presentation, such as "did:ccd:testnet:cred:a7d3…" (96 hex
// characters: the credential registration id), and captures the network and the id.
const ACCOUNT_CREDENTIAL = /^did:ccd:([a-z]+):cred:([0-9a-f]{96})$/;

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Narrows untrusted JSON to a record, or throws saying what is wrong with it. */
export function parseOwnerProof(value: unknown): OwnerProofRecord {
    if (!isObject(value)) throw new Error('an owner proof is a JSON object');
    if (value.type !== OWNER_PROOF_TYPE || value.version !== 1) throw new Error(`not a ${OWNER_PROOF_TYPE} record of version 1`);
    if (value.network !== 'testnet') throw new Error('only testnet proofs can be checked');
    for (const name of ['badge', 'account', 'created', 'recordId'] as const) {
        if (typeof value[name] !== 'string' || value[name] === '') throw new Error(`the record has no ${name}`);
    }
    const anchors = value.anchors;
    if (!isObject(anchors) || typeof anchors.request !== 'string' || typeof anchors.record !== 'string') {
        throw new Error('the record does not name its two anchor transactions');
    }
    if (!isObject(value.request) || !isObject(value.presentation)) throw new Error('the record holds no request or no presentation');
    const proves = Array.isArray(value.proves) ? value.proves.filter((fact): fact is OwnerFact => OWNER_FACTS.includes(fact as OwnerFact)) : [];
    return { ...(value as unknown as OwnerProofRecord), proves };
}

export function nodeClient(nodeUrl: string): ConcordiumGRPCClient {
    const url = new URL(nodeUrl);
    // 20000 is the gRPC port of Concordium's public nodes.
    return new ConcordiumGRPCWebClient(`${url.protocol}//${url.hostname}`, url.port === '' ? 20000 : Number(url.port));
}

/** Asks the agent registry, through the node, whether the account holds the badge's token (CIS-2 `balanceOf`). */
export function holdsBadgeOnChain(grpc: ConcordiumGRPCClient): (badge: string, account: string) => Promise<boolean> {
    return async (badge, account) => {
        const token = tokenAddressFromBase58(badge);
        if (token.contract.index !== AGENT_REGISTRY.index || token.contract.subindex !== AGENT_REGISTRY.subindex) {
            throw new Error(`the badge is not a token of the agent registry <${AGENT_REGISTRY.index},${AGENT_REGISTRY.subindex}>`);
        }
        const registry = await CIS2Contract.create(grpc, token.contract);
        return (await registry.balanceOf({ tokenId: token.id, address: AccountAddress.fromBase58(account) })) > 0n;
    };
}

const reason = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/**
 * Checks an owner proof against a Concordium node and says, line by line, what held.
 *
 * - `badge_named`: the request, and the presentation made for it, name this badge.
 * - `request_anchored`: the request is the one anchored on chain, and the wallet answered that very anchor.
 * - `proof_valid`: the zero-knowledge proof verifies against the credential's commitments on chain, for an account
 *   credential, and for exactly the statements that were asked.
 * - `credential_active`: the identity credential behind it is in its validity period now.
 * - `record_anchored`: the hash of this request and presentation equals the hash anchored on chain, so neither was
 *   changed since.
 * - `owner_credential`: the credential belongs to the account the record names, and that account holds the badge.
 * - `facts_proved`: the statements really carry every fact the record lists.
 */
export async function verifyOwnerProof(
    value: unknown,
    node: string | ConcordiumGRPCClient = TESTNET_NODE,
    options: VerifyOwnerProofOptions = {}
): Promise<OwnerProofCheck> {
    const record = parseOwnerProof(value);
    const grpc = typeof node === 'string' ? nodeClient(node) : node;
    const holdsBadge = options.holdsBadge ?? holdsBadgeOnChain(grpc);
    const lines: ProofCheckLine[] = [];
    const check = async (id: ProofCheckId, run: () => Promise<void>): Promise<boolean> => {
        try {
            await run();
            lines.push({ id, ok: true });
            return true;
        } catch (cause) {
            lines.push({ id, ok: false, detail: reason(cause) });
            return false;
        }
    };
    const fail = (message: string): never => {
        throw new Error(message);
    };

    const request = VerificationRequestV1.fromJSON(record.request);
    const presentation = VerifiablePresentationV1.fromJSON(record.presentation);
    const asked: Statement[] = record.request.subjectClaims.flatMap((claim) => claim.statements);
    const proved: Statement[] = record.presentation.verifiableCredential.flatMap((credential) => credential.credentialSubject.statement);

    await check('badge_named', async () => {
        const given = record.request.context.given;
        const resource = given.find((entry) => entry.label === 'ResourceID')?.context;
        if (resource !== badgeResource(record.badge)) fail(`the request names ${String(resource)}, not this badge`);
        const answered = record.presentation.presentationContext.given;
        // Concordium's own audit check compares the two contexts but does not wait for the result (web-sdk 12.0.2,
        // audit-record.js createChecked), so a presentation made for another request would pass it. Compared here.
        const same = given.length === answered.length && given.every((entry) => answered.some((other) => other.label === entry.label && other.context === entry.context));
        if (!same) fail('the presentation was made for another request');
    });

    let requestAnchoredAt: Date | undefined;
    await check('request_anchored', async () => {
        if (String(request.transactionRef) !== record.anchors.request) fail('the request names another anchor transaction than the record');
        const { blockHash } = await VerificationRequestV1.verifyAnchor(request, grpc);
        const answered = record.presentation.presentationContext.requested.find((entry) => entry.label === 'BlockHash')?.context;
        if (answered !== String(blockHash)) fail('the presentation was not made against the block that holds the request anchor');
        requestAnchoredAt = (await grpc.getBlockInfo(blockHash)).blockSlotTime;
    });

    let statuses: CredentialStatus[] | undefined;
    await check('proof_valid', async () => {
        if (!presentation.verifiableCredential.every((credential) => ACCOUNT_CREDENTIAL.test(credential.credentialSubject.id))) {
            fail('the proof is not made with an account credential, so it cannot be tied to the badge owner');
        }
        const issuers = new Set(record.request.subjectClaims.flatMap((claim) => claim.issuers));
        if (!presentation.verifiableCredential.every((credential) => issuers.has(credential.issuer))) fail('the credential comes from an identity provider the request did not allow');
        if (asked.length !== proved.length || !asked.every((statement, index) => sameStatement(statement, proved[index] ?? fail('a statement is missing')))) {
            fail('the statements proved are not the statements asked');
        }
        const verified = await VerifiablePresentationV1.verifyWithNode(presentation, grpc, 'Testnet').catch((cause: unknown) => fail(`the proof does not verify: ${reason(cause)}`));
        if (verified.type === 'failed') throw verified.error;
        statuses = verified.result.credentialsStatus;
    });

    await check('credential_active', async () => {
        if (statuses === undefined) fail('not checked, because the proof did not verify');
        else if (!statuses.every((status) => status === CredentialStatus.Active)) fail('the identity credential is expired or not yet valid');
    });

    let provedOn: string | undefined;
    await check('record_anchored', async () => {
        const audit = VerificationAuditRecordV1.create(record.recordId, request, presentation);
        const { blockHash } = await VerificationAuditRecordV1.verifyAnchor(audit, TransactionHash.fromHexString(record.anchors.record), grpc);
        provedOn = (await grpc.getBlockInfo(blockHash)).blockSlotTime.toISOString();
    });

    await check('owner_credential', async () => {
        const [credential] = presentation.verifiableCredential;
        const id = ACCOUNT_CREDENTIAL.exec(credential?.credentialSubject.id ?? '')?.[2] ?? fail('no account credential in the presentation');
        const holder = (await grpc.getAccountInfo(CredentialRegistrationId.fromHexString(id))).accountAddress.address;
        if (holder !== record.account) fail(`the credential belongs to ${holder}, not to ${record.account}`);
        if (!(await holdsBadge(record.badge, holder))) fail(`${holder} does not hold this badge on chain`);
    });

    // Facts are read as of the day the request was anchored: "adult" is a statement about a birth date and a day.
    const proves = factsOf(proved, requestAnchoredAt ?? new Date(record.created));
    await check('facts_proved', async () => {
        const missing = record.proves.filter((fact) => !proves.includes(fact));
        if (record.proves.length === 0) fail('the record lists no fact');
        if (missing.length > 0) fail(`the statements do not prove: ${missing.join(', ')}`);
    });

    return {
        ok: lines.every((line) => line.ok),
        badge: record.badge,
        account: record.account,
        proves,
        ...(provedOn === undefined ? {} : { provedOn }),
        lines,
        checkedAt: new Date((options.now ?? Date.now)()).toISOString(),
    };
}

/** The registry metadata key an owner pins a proof under, on the agent's own entry. */
export const OWNER_PROOF_METADATA_KEY = 'owner-proof';

/**
 * What the owner writes on the agent's registry entry with `setMetadata`: the record anchor's transaction hash
 * (32 bytes) followed by the request's anchor hash (32 bytes), which covers the statements and the badge. With it
 * on chain, a stranger starts from the badge alone and knows which record to ask for and that it is the owner's.
 */
export function ownerProofPin(record: OwnerProofRecord): { key: string; valueHex: string } {
    const request = VerificationRequestV1.fromJSON(record.request);
    const requestHash = VerificationRequestV1.computeAnchorHash(request.context, request.subjectClaims);
    return { key: OWNER_PROOF_METADATA_KEY, valueHex: `${record.anchors.record}${Buffer.from(requestHash).toString('hex')}` };
}
