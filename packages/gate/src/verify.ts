import {
    addressForKey,
    chainFamily,
    contentDigest,
    MemoryNonceStore,
    readBadgeHeader,
    REGISTRIES,
    RegistryError,
    ServiceReader,
    verifyEthereumRequest,
    verifySolanaRequest,
    type AgentRecord,
    type Caip2,
    type NonceStore,
    type RegistryReader,
} from '@linkgate/core';

import { OwnerLimiter } from './limiter';
import { AGENT_ID_RESTS_ON } from './types';
import type {
    AgentIdPerson,
    DoorNeeds,
    DoorRule,
    GateError,
    GateOptions,
    GateReceipt,
    KnownPeer,
    Lane,
    OwnerFactsProof,
    ProofScheme,
    ProvedOwnerFacts,
    VerifiedAgent,
    Verdict,
} from './types';

type Refusal = Extract<Verdict, { allowed: false }>;

/** A key that signed this request, and the scheme it used. */
interface Signer {
    scheme: ProofScheme;
    chain: Caip2;
    address: string;
}

/** What one gate keeps between requests. Built once per options object, so spent nonces and buckets are remembered. */
interface GateState {
    reader: RegistryReader;
    nonceStore: NonceStore;
    limiter: OwnerLimiter | null;
    /** Public callers have no owner to count by, so they are counted by what `callerOf` names. */
    publicLimiter: OwnerLimiter | null;
}

const states = new WeakMap<GateOptions, GateState>();

function stateOf(options: GateOptions): GateState {
    const known = states.get(options);
    if (known !== undefined) return known;
    const state: GateState = {
        reader: options.reader ?? new ServiceReader({ network: options.network }),
        nonceStore: options.nonceStore ?? new MemoryNonceStore(),
        limiter: options.limitPerOwner === undefined ? null : new OwnerLimiter(options.limitPerOwner),
        publicLimiter: options.lanes?.public === undefined ? null : new OwnerLimiter(options.lanes.public.limitPerCaller),
    };
    states.set(options, state);
    return state;
}

/** The registries a gate accepts when the operator names none: the Agent Registry of its own network. */
export function trustedRegistries(options: GateOptions): string[] {
    const registry = REGISTRIES[options.network];
    return options.trustedRegistries ?? [`${registry.caip2}:${registry.cis8004.index}.${registry.cis8004.subindex}`];
}

function refuse(level: Refusal['level'], status: Refusal['status'], error: GateError, detail?: string, needs?: DoorNeeds): Refusal {
    return { allowed: false, level, status, error, ...(detail === undefined ? {} : { detail }), ...(needs === undefined ? {} : { needs }) };
}

/** A proof older than this is not taken unless the rule says otherwise. About a quarter: long enough not to nag. */
export const DEFAULT_MAX_PROOF_AGE_DAYS = 90;
const DAY_MS = 86_400_000;

/** The rule for this request: the door's own when it has one, else the facts the gate was set up to ask for. */
async function ruleFor(request: Request, options: GateOptions): Promise<DoorRule | null> {
    const rule = options.door === undefined ? null : await options.door(request);
    if (rule !== null) return rule;
    const facts = options.require?.owner ?? [];
    return facts.length > 0 ? { level: 'facts', facts } : null;
}

function needsOf(rule: DoorRule): DoorNeeds {
    return {
        level: rule.level,
        facts: rule.level === 'facts' ? (rule.facts ?? []) : [],
        maxProofAgeDays: rule.maxProofAgeDays ?? DEFAULT_MAX_PROOF_AGE_DAYS,
        ...(rule.agentId === true ? { agentId: true as const } : {}),
    };
}

/** A proof as the verdict and the receipt carry it, when it holds for this badge today. Otherwise why not. */
function standing(proof: OwnerFactsProof, badge: string, rule: DoorRule | null, now: number): ProvedOwnerFacts | 'wrong_badge' | 'invalid' | 'stale' {
    // Compared before anything else: a proof made for another agent may be perfectly valid, for that agent.
    if (proof.badge !== badge) return 'wrong_badge';
    if (!proof.ok || proof.provedOn === null) return 'invalid';
    const limit = (rule?.maxProofAgeDays ?? DEFAULT_MAX_PROOF_AGE_DAYS) * DAY_MS;
    if (now - Date.parse(proof.provedOn) > limit) return 'stale';
    return { proves: proof.proves, provedOn: proof.provedOn, record: proof.record, source: proof.source };
}

/**
 * The owner facts of a caller whose badge and key already held. For a door that asks for facts this either
 * returns them or the refusal that says what is missing. For any other door a proof sent with the request is
 * read and attached when it holds, and never held against the caller when it does not.
 */
async function ownerFactsOf(agent: AgentRecord, request: Request, rule: DoorRule | null, options: GateOptions): Promise<ProvedOwnerFacts | Refusal | null> {
    const asked = rule?.level === 'facts';
    const wanted = asked ? (rule.facts ?? []) : [];
    if (asked && wanted.length === 0) return null;
    const needs = rule === null ? undefined : needsOf(rule);
    // A gate with no way to check a proof refuses everyone a fact is asked of: the safe side to be wrong on.
    if (options.ownerFacts === undefined) return asked ? refuse('denied', 403, 'owner_fact_missing', 'this gate cannot check owner facts', needs) : null;

    let proof: OwnerFactsProof | null;
    try {
        const caller = { badge: agent.badge, tokenId: agent.tokenId, ownerAccount: agent.ownerAccount, ...(agent.agentUri === undefined ? {} : { agentUri: agent.agentUri }) };
        proof = await options.ownerFacts(caller, request, asked ? 'required' : 'offered');
    } catch (cause) {
        if (!asked) return null;
        return unavailable('verification_unavailable', cause instanceof Error ? `owner proof not checked: ${cause.message}` : 'owner proof not checked');
    }
    if (proof === null) return asked ? refuse('denied', 403, 'owner_fact_missing', undefined, needs) : null;

    const held = standing(proof, agent.badge, rule, (options.now ?? Date.now)());
    if (typeof held !== 'string') {
        const missing = wanted.filter((fact) => !held.proves.includes(fact));
        return missing.length === 0 ? held : refuse('denied', 403, 'owner_fact_missing', `not proved: ${missing.join(', ')}`, needs);
    }
    if (!asked || needs === undefined) return null;
    if (held === 'wrong_badge') return refuse('denied', 403, 'owner_fact_wrong_badge', `the proof was made for ${proof.badge}`, needs);
    if (held === 'stale') return refuse('denied', 403, 'owner_fact_stale', undefined, { ...needs, ...(proof.provedOn === null ? {} : { provedOn: proof.provedOn }) });
    return refuse('denied', 403, 'owner_fact_missing', `the proof does not check out: ${proof.failed ?? 'not anchored'}`, needs);
}

const unavailable = (error: 'registry_unavailable' | 'verification_unavailable', detail: string): Refusal => ({
    allowed: false,
    level: 'unavailable',
    status: 503,
    error,
    detail,
    retryAfterSeconds: 15,
});

// Matches the key id an ERC-8128 signature carries: keyid="eip155:<chain id>:0x…"
const ETHEREUM_KEY_ID = /;keyid="eip155:/;
// Matches the label of this project's ed25519 signature at the start of the header or after a comma: sol=
const SOLANA_LABEL = /(?:^|,)\s*sol=/;

/**
 * Checks every signature the request carries. A request may be signed twice, once per scheme; the badge decides
 * later which signer has to match. Returns the signers that held, or the reason the first one failed.
 */
async function signersOf(request: Request, state: GateState, options: GateOptions): Promise<Signer[] | Refusal> {
    const header = request.headers.get('signature-input');
    if (header === null) return refuse('unlinked', 401, 'agent_proof_required');
    const verifyOptions = { nonceStore: state.nonceStore, ...(options.now === undefined ? {} : { now: options.now }) };
    const signers: Signer[] = [];
    let failure: Refusal | null = null;

    if (ETHEREUM_KEY_ID.test(header)) {
        const verdict = await verifyEthereumRequest(request, verifyOptions);
        if (verdict.ok) signers.push({ scheme: 'erc8128', chain: verdict.chain, address: verdict.address });
        else if (verdict.reason === 'signature_verification_unavailable') return unavailable('verification_unavailable', verdict.reason);
        else {
            const error = verdict.reason === 'request_expired' ? 'expired' : verdict.reason === 'nonce_reused' ? 'replay' : 'bad_signature';
            failure = refuse('unlinked', 401, error, verdict.reason);
        }
    }
    if (SOLANA_LABEL.test(header)) {
        const verdict = await verifySolanaRequest(request, verifyOptions);
        if (verdict.ok) signers.push({ scheme: 'rfc9421-ed25519', chain: verdict.chain, address: verdict.address });
        else if (verdict.reason === 'nonce_store_unavailable') return unavailable('verification_unavailable', verdict.reason);
        else {
            const error = verdict.reason === 'request_expired' ? 'expired' : verdict.reason === 'nonce_reused' ? 'replay' : 'bad_signature';
            failure ??= refuse('unlinked', 401, error, verdict.reason);
        }
    }

    if (signers.length > 0) return signers;
    return failure ?? refuse('unlinked', 401, 'agent_proof_required');
}

/** The signer that is the agent's own registered key, or `null` when none of the signers is. */
function matchingSigner(agent: AgentRecord, signers: Signer[], strictNamespace: boolean): Signer | null {
    const key = agent.externalKey;
    if (key === undefined) return null;
    // The address is derived here from the key on chain. An address in a header or a card proves nothing.
    const registered = addressForKey(key);
    if (registered === null) return null;
    const family = chainFamily(key.namespace);
    for (const signer of signers) {
        if (chainFamily(signer.chain) !== family) continue;
        if (strictNamespace && signer.chain !== key.namespace) continue;
        // Ethereum addresses differ only in the casing of their checksum. Solana addresses are case-sensitive.
        const same = family === 'eip155' ? signer.address.toLowerCase() === registered.toLowerCase() : signer.address === registered;
        if (same) return signer;
    }
    return null;
}

/** What the gate decided, and who it was about, for the receipt. */
interface Outcome {
    verdict: Verdict;
    agent: AgentRecord | null;
    lane?: { level: Lane; peer: string | null };
    door?: NonNullable<GateReceipt['door']>;
    /** On the Agent ID lane, once the ledger named who stands behind the key. */
    person?: AgentIdPerson;
}

/** The receipt's account of the rule in force and of what the decision rested on. */
function doorLine(rule: DoorRule, basis: NonNullable<GateReceipt['door']>['basis'], proved?: ProvedOwnerFacts): NonNullable<GateReceipt['door']> {
    const needs = needsOf(rule);
    return {
        level: needs.level,
        ...(needs.facts.length === 0 ? {} : { facts: needs.facts }),
        ...(proved === undefined ? {} : { proof: proved.record, provedOn: proved.provedOn }),
        basis,
    };
}

// Matches an Authorization header that carries a bearer token (RFC 6750 §2.1), and captures the token.
const BEARER = /^Bearer\s+([A-Za-z0-9\-._~+/]+=*)\s*$/i;

/**
 * Which door a request is judged at. A signed request that carries a badge is always judged by its badge. One
 * signed with an Ethereum-style key and carrying no badge at all is looked up on the ledger, where that lane is
 * open; with a badge header of any kind, even a broken one, it stays on the badge path.
 */
function laneOf(request: Request, options: GateOptions): Lane | 'badge' {
    const lanes = options.lanes;
    const signed = request.headers.get('signature-input');
    if (lanes === undefined) return 'badge';
    if (signed !== null) {
        if (lanes.agentId === undefined || !ETHEREUM_KEY_ID.test(signed)) return 'badge';
        const badge = readBadgeHeader(request.headers);
        return !badge.ok && badge.reason === 'badge_header_missing' ? 'agent-id' : 'badge';
    }
    const authorization = request.headers.get('authorization');
    if (authorization !== null) return lanes.peers !== undefined && BEARER.test(authorization) ? 'peer' : 'badge';
    return lanes.public !== undefined ? 'public' : 'badge';
}

async function decidePeer(request: Request, options: GateOptions): Promise<Outcome> {
    const lookup = options.lanes?.peers;
    const token = BEARER.exec(request.headers.get('authorization') ?? '')?.[1];
    if (lookup === undefined || token === undefined) return { verdict: refuse('unlinked', 401, 'agent_proof_required'), agent: null };
    let peer: KnownPeer | null;
    try {
        peer = await lookup(token, request);
    } catch (cause) {
        const detail = cause instanceof Error ? `peer lookup failed: ${cause.message}` : 'peer lookup failed';
        return { verdict: unavailable('verification_unavailable', detail), agent: null, lane: { level: 'peer', peer: null } };
    }
    if (peer === null) return { verdict: refuse('unlinked', 401, 'bad_peer_token'), agent: null, lane: { level: 'peer', peer: null } };
    return { verdict: { allowed: true, level: 'peer', peer }, agent: null, lane: { level: 'peer', peer: peer.id } };
}

function decidePublic(request: Request, options: GateOptions): Outcome {
    const state = stateOf(options);
    const open = options.lanes?.public;
    if (open === undefined || state.publicLimiter === null) return { verdict: refuse('unlinked', 401, 'agent_proof_required'), agent: null };
    const caller = open.callerOf(request);
    const wait = state.publicLimiter.take(caller, (options.now ?? Date.now)());
    const lane = { level: 'public' as const, peer: null };
    if (wait > 0) {
        return { verdict: { allowed: false, level: 'limited', status: 429, error: 'rate_limited', retryAfterSeconds: wait }, agent: null, lane };
    }
    return { verdict: { allowed: true, level: 'public', caller }, agent: null, lane };
}

const sameAddress = (one: string, other: string): boolean => one.toLowerCase() === other.toLowerCase();

/**
 * A caller that signed with its own key and showed no badge. The ledger on BNB Chain says whether an Agent ID
 * holder stands behind that key. Nothing here reads Concordium, and passing here makes nobody a verified owner.
 */
async function decideByAgentId(request: Request, options: GateOptions, rule: DoorRule | null): Promise<Outcome> {
    const state = stateOf(options);
    const lookup = options.lanes?.agentId;
    const lane = { level: 'agent-id' as const, peer: null };
    if (lookup === undefined) return { verdict: refuse('unlinked', 401, 'agent_proof_required'), agent: null };

    const signers = await signersOf(request, state, options);
    if (!Array.isArray(signers)) return { verdict: signers, agent: null, lane };
    const signer = signers.find((candidate) => candidate.scheme === 'erc8128');
    if (signer === undefined) return { verdict: refuse('unlinked', 401, 'agent_proof_required'), agent: null, lane };

    let person: AgentIdPerson | null;
    try {
        person = await lookup(signer.address);
    } catch (cause) {
        // Never `onRegistryError`: that choice is about Concordium's registry. A ledger that cannot be read
        // vouches for nobody, so nobody passes on its word.
        return { verdict: unavailable('verification_unavailable', cause instanceof Error ? `ledger not read: ${cause.message}` : 'ledger not read'), agent: null, lane };
    }
    if (person === null) return { verdict: refuse('unlinked', 401, 'agent_id_not_bound', 'no Agent ID holder stands behind this key', rule === null ? undefined : needsOf(rule)), agent: null, lane };

    const owner = person.owner;
    if (rule?.level === 'named' && !(rule.named ?? []).some((name) => sameAddress(name, owner))) {
        return { verdict: refuse('denied', 403, 'owner_denied', 'not one of the agents this owner named', needsOf(rule)), agent: null, lane, person };
    }
    if (options.denyOwners?.some((denied) => sameAddress(denied, owner)) === true) return { verdict: refuse('denied', 403, 'owner_denied'), agent: null, lane, person };
    if (options.allowOwners !== undefined && !options.allowOwners.some((allowed) => sameAddress(allowed, owner))) {
        return { verdict: refuse('denied', 403, 'owner_denied'), agent: null, lane, person };
    }
    if (state.limiter !== null) {
        // Counted by the person, not the key: one holder who binds a hundred keys still has one bucket. The
        // prefix keeps a BNB Chain address from ever sharing a bucket with a Concordium account.
        const wait = state.limiter.take(`agent-id:${owner.toLowerCase()}`, (options.now ?? Date.now)());
        if (wait > 0) return { verdict: { allowed: false, level: 'limited', status: 429, error: 'rate_limited', retryAfterSeconds: wait }, agent: null, lane, person };
    }
    return { verdict: { allowed: true, level: 'agent-id', person }, agent: null, lane, person };
}

async function decide(request: Request, options: GateOptions): Promise<Outcome> {
    let rule: DoorRule | null;
    try {
        rule = await ruleFor(request, options);
    } catch (cause) {
        // Without the rule nobody can say who may come in. Nobody does.
        return { verdict: unavailable('verification_unavailable', cause instanceof Error ? `door rule not read: ${cause.message}` : 'door rule not read'), agent: null };
    }
    const lane = laneOf(request, options);
    if (lane === 'badge') return decideByBadge(request, options, rule);
    if (lane === 'agent-id') {
        // A door for verified owners or proved facts asks for a badge, which this caller did not show. It is
        // let in there only when the door's owner chose to take Agent ID holders as well.
        const takes = rule === null || rule.level === 'anyone' || rule.level === 'named' || rule.agentId === true;
        if (rule !== null && !takes) {
            const turnedAway = refuse('unlinked', 401, 'agent_proof_required', `this door is for ${rule.level === 'facts' ? 'agents whose owner proved a fact on Concordium' : 'agents with a verified owner on Concordium'}`, needsOf(rule));
            return { verdict: turnedAway, agent: null, lane: { level: lane, peer: null }, door: doorLine(rule, 'asserted by the operator') };
        }
        const outcome = await decideByAgentId(request, options, rule);
        if (rule === null) return outcome;
        const basis = outcome.person === undefined ? 'asserted by the operator' : outcome.person.credential === 'agent-id' ? 'Agent ID read from BNB Chain' : 'Agent ID stand-in read from the BNB Chain test network';
        return { ...outcome, door: doorLine(rule, basis) };
    }
    // A caller with no credentials passes only a door open to anyone. A peer holds a token the owner issued to
    // it, so it is one of the agents the owner named, and nothing more: no chain says who stands behind it.
    const open = rule === null || rule.level === 'anyone' || (lane === 'peer' && rule.level === 'named');
    if (rule !== null && !open) {
        const turnedAway = refuse('unlinked', 401, 'agent_proof_required', `this door is for ${rule.level === 'facts' ? 'agents whose owner proved a fact' : rule.level === 'named' ? 'agents its owner named' : 'agents with a verified owner'}`, needsOf(rule));
        return { verdict: turnedAway, agent: null, lane: { level: lane, peer: null }, door: doorLine(rule, 'asserted by the operator') };
    }
    const outcome = lane === 'peer' ? await decidePeer(request, options) : decidePublic(request, options);
    return rule === null ? outcome : { ...outcome, door: doorLine(rule, 'asserted by the operator') };
}

async function decideByBadge(request: Request, options: GateOptions, rule: DoorRule | null): Promise<Outcome> {
    const outcome = await decideByBadgeUnder(request, options, rule);
    if (rule === null && outcome.proved === undefined) return outcome;
    const { proved, ...decided } = outcome;
    // A caller that brought no proof of who it is learns here what the door asks beyond a badge, in one answer.
    const verdict = !decided.verdict.allowed && decided.verdict.status === 401 && rule !== null ? { ...decided.verdict, needs: needsOf(rule) } : decided.verdict;
    return { ...decided, verdict, door: doorLine(rule ?? { level: 'verified' }, 'verified by Concordium', verdict.allowed ? proved : undefined) };
}

async function decideByBadgeUnder(request: Request, options: GateOptions, rule: DoorRule | null): Promise<Outcome & { proved?: ProvedOwnerFacts }> {
    const state = stateOf(options);
    const signers = await signersOf(request, state, options);
    if (!Array.isArray(signers)) return { verdict: signers, agent: null };

    const header = readBadgeHeader(request.headers);
    if (!header.ok) return { verdict: refuse('unlinked', 401, header.reason), agent: null };
    // A badge that names a chain must name one this gate trusts. A registry anyone can deploy proves nothing.
    if (header.chain !== null && !trustedRegistries(options).some((registry) => registry.startsWith(`${header.chain}:`))) {
        return { verdict: refuse('unlinked', 401, 'untrusted_registry'), agent: null };
    }

    let agent: AgentRecord | null;
    try {
        agent = await state.reader.agentByBadge(header.badge);
    } catch (cause) {
        // The registry rejects a badge it cannot decode, such as one with a wrong checksum. That is the caller's
        // mistake, not an outage, and it gets the same answer as a badge nobody holds.
        if (!(cause instanceof RegistryError) || cause.code !== 'REGISTRY_REJECTED') throw cause;
        agent = null;
    }
    if (agent === null) return { verdict: refuse('unlinked', 401, 'unknown_badge'), agent: null };
    if (agent.status !== 'Active') return { verdict: refuse('revoked', 403, 'revoked'), agent };

    const signer = matchingSigner(agent, signers, options.require?.strictNamespace === true);
    if (signer === null || agent.externalKey === undefined) return { verdict: refuse('mismatch', 403, 'key_mismatch'), agent };

    // The agent record alone is not enough: a key can be revoked, or taken over by another owner, after the agent
    // was registered. So the binding is read live on every request.
    const binding = await state.reader.ownerOfKey(agent.externalKey);
    if (binding === null || binding.status !== 'Active' || binding.owner !== agent.ownerAccount) {
        return { verdict: refuse('revoked', 403, 'revoked', 'binding_inactive'), agent };
    }

    if (options.require?.cardHash === true) {
        const card = await state.reader.cardCheck(agent.badge);
        if (card.hashMatches !== true) return { verdict: refuse('mismatch', 403, 'card_hash_mismatch'), agent };
    }

    if (rule?.level === 'named' && !(rule.named ?? []).some((name) => name === agent.badge || name === agent.ownerAccount)) {
        return { verdict: refuse('denied', 403, 'owner_denied', 'not one of the agents this owner named', needsOf(rule)), agent };
    }
    const proved = await ownerFactsOf(agent, request, rule, options);
    if (proved !== null && 'allowed' in proved) return { verdict: proved, agent };

    if (options.denyOwners?.includes(agent.ownerAccount) === true) return { verdict: refuse('denied', 403, 'owner_denied'), agent };
    if (options.allowOwners !== undefined && !options.allowOwners.includes(agent.ownerAccount)) {
        return { verdict: refuse('denied', 403, 'owner_denied'), agent };
    }

    if (state.limiter !== null) {
        const wait = state.limiter.take(agent.ownerAccount, (options.now ?? Date.now)());
        if (wait > 0) {
            return { verdict: { allowed: false, level: 'limited', status: 429, error: 'rate_limited', retryAfterSeconds: wait }, agent };
        }
    }

    const requestDigest = await boundDigest(request);
    const verified: VerifiedAgent = {
        badge: agent.badge,
        tokenId: agent.tokenId,
        ownerAccount: agent.ownerAccount,
        scheme: signer.scheme,
        chain: signer.chain,
        address: signer.address,
        ...(proved === null ? {} : { ownerFacts: proved }),
        ...(requestDigest === null ? {} : { requestDigest }),
    };
    return { verdict: { allowed: true, level: 'verified', agent: verified }, agent, ...(proved === null ? {} : { proved }) };
}

/**
 * The Content-Digest the caller's signature covered, read only after the signature held. Both schemes refuse a
 * request with a body whose digest is unsigned or does not match it, so a header equal to the body's digest names
 * these bytes. Null for a request with no body, or a header in any other form.
 */
async function boundDigest(request: Request): Promise<string | null> {
    const body = new Uint8Array(await request.clone().arrayBuffer());
    if (body.length === 0) return null;
    const digest = contentDigest(body);
    return request.headers.get('content-digest')?.trim() === digest ? digest : null;
}

/**
 * Decides whether a request comes from an agent with an accountable owner. It never throws for a caller's
 * mistake or for an outage: every such case is a verdict. Any error means "not verified".
 */
export async function verifyRequest(request: Request, options: GateOptions): Promise<Verdict> {
    let outcome: Outcome;
    try {
        outcome = await decide(request, options);
    } catch (cause) {
        if (!(cause instanceof RegistryError)) throw cause;
        const verdict: Verdict =
            options.onRegistryError === 'allow-unverified'
                ? { allowed: true, level: 'unverified', reason: 'registry_unavailable' }
                : unavailable('registry_unavailable', cause.code);
        outcome = { verdict, agent: null };
    }

    const { verdict, agent, lane, door, person } = outcome;
    if (options.receipts !== undefined) {
        const url = new URL(request.url);
        const receipt: GateReceipt = {
            at: new Date((options.now ?? Date.now)()).toISOString(),
            method: request.method,
            path: url.pathname,
            allowed: verdict.allowed,
            error: verdict.allowed ? null : verdict.error,
            badge: agent?.badge ?? null,
            ownerAccount: agent?.ownerAccount ?? null,
            // A badge caller's line is left exactly as it was before there were lanes, so its hash is too.
            ...(lane === undefined ? {} : { level: lane.level, peer: lane.peer }),
            ...(person === undefined ? {} : { person: { owner: person.owner, key: person.key, chain: person.chain, ledger: person.ledger, restsOn: AGENT_ID_RESTS_ON[person.credential] } }),
            ...(verdict.allowed && verdict.level === 'verified' && verdict.agent.requestDigest !== undefined ? { requestDigest: verdict.agent.requestDigest } : {}),
            // Likewise a line written with no door rule in force carries no `door`.
            ...(door === undefined ? {} : { door }),
        };
        try {
            await options.receipts.write(receipt);
        } catch (cause) {
            // A request that passes without leaving a record is worse than one that is turned away.
            return unavailable('verification_unavailable', cause instanceof Error ? `receipt not written: ${cause.message}` : 'receipt not written');
        }
    }
    return verdict;
}
