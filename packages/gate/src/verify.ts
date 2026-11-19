import {
    addressForKey,
    chainFamily,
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
import type { GateError, GateOptions, ProofScheme, VerifiedAgent, Verdict } from './types';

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
}

const states = new WeakMap<GateOptions, GateState>();

function stateOf(options: GateOptions): GateState {
    const known = states.get(options);
    if (known !== undefined) return known;
    const state: GateState = {
        reader: options.reader ?? new ServiceReader({ network: options.network }),
        nonceStore: options.nonceStore ?? new MemoryNonceStore(),
        limiter: options.limitPerOwner === undefined ? null : new OwnerLimiter(options.limitPerOwner),
    };
    states.set(options, state);
    return state;
}

/** The registries a gate accepts when the operator names none: the Agent Registry of its own network. */
export function trustedRegistries(options: GateOptions): string[] {
    const registry = REGISTRIES[options.network];
    return options.trustedRegistries ?? [`${registry.caip2}:${registry.cis8004.index}.${registry.cis8004.subindex}`];
}

function refuse(level: Refusal['level'], status: Refusal['status'], error: GateError, detail?: string): Refusal {
    return detail === undefined ? { allowed: false, level, status, error } : { allowed: false, level, status, error, detail };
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

async function decide(request: Request, options: GateOptions): Promise<{ verdict: Verdict; agent: AgentRecord | null }> {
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

    // Owner facts need an attestation from a trusted verifier. Until that check exists, a gate that asks for a
    // fact refuses everyone, which is the safe side to be wrong on.
    if ((options.require?.owner ?? []).length > 0) return { verdict: refuse('denied', 403, 'owner_fact_missing'), agent };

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

    const verified: VerifiedAgent = {
        badge: agent.badge,
        tokenId: agent.tokenId,
        ownerAccount: agent.ownerAccount,
        scheme: signer.scheme,
        chain: signer.chain,
        address: signer.address,
    };
    return { verdict: { allowed: true, level: 'verified', agent: verified }, agent };
}

/**
 * Decides whether a request comes from an agent with an accountable owner. It never throws for a caller's
 * mistake or for an outage: every such case is a verdict. Any error means "not verified".
 */
export async function verifyRequest(request: Request, options: GateOptions): Promise<Verdict> {
    let outcome: { verdict: Verdict; agent: AgentRecord | null };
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

    const { verdict, agent } = outcome;
    if (options.receipts !== undefined) {
        const url = new URL(request.url);
        try {
            await options.receipts.write({
                at: new Date((options.now ?? Date.now)()).toISOString(),
                method: request.method,
                path: url.pathname,
                allowed: verdict.allowed,
                error: verdict.allowed ? null : verdict.error,
                badge: agent?.badge ?? null,
                ownerAccount: agent?.ownerAccount ?? null,
            });
        } catch (cause) {
            // A request that passes without leaving a record is worse than one that is turned away.
            return unavailable('verification_unavailable', cause instanceof Error ? `receipt not written: ${cause.message}` : 'receipt not written');
        }
    }
    return verdict;
}
