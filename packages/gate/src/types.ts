import type { Caip2, NonceStore, RegistryReader } from '@linkgate/core';

/** A fact about an agent's owner that a gate can ask for. The owner proves it once; the gate never sees the data behind it. */
export type OwnerFact = 'adult';

export type ProofScheme = 'erc8128' | 'rfc9421-ed25519';

/** The caller, once every check has passed. */
export interface VerifiedAgent {
    badge: string;
    tokenId: bigint;
    /** The Concordium account of the accountable owner. Limits and deny lists are keyed by this, not by the key. */
    ownerAccount: string;
    scheme: ProofScheme;
    /** The chain and address of the key that signed the request. */
    chain: Caip2;
    address: string;
}

export type GateError =
    | 'agent_proof_required'
    | 'bad_signature'
    | 'expired'
    | 'replay'
    | 'badge_header_missing'
    | 'badge_header_invalid'
    | 'unknown_badge'
    | 'untrusted_registry'
    | 'revoked'
    | 'key_mismatch'
    | 'card_hash_mismatch'
    | 'owner_fact_missing'
    | 'owner_denied'
    | 'rate_limited'
    | 'registry_unavailable'
    | 'verification_unavailable'
    /**
     * Never returned by the gate itself. A gateway that charges for calls writes it into the record for a caller
     * that passed every check here and was then asked to pay first.
     */
    | 'payment_required';

export type Verdict =
    | { allowed: true; level: 'verified'; agent: VerifiedAgent }
    /** Let through without a check, because the registry was down and the operator chose to stay open. */
    | { allowed: true; level: 'unverified'; reason: 'registry_unavailable' }
    | {
          allowed: false;
          level: 'unlinked' | 'mismatch' | 'revoked' | 'denied' | 'limited' | 'unavailable';
          status: 401 | 403 | 429 | 503;
          error: GateError;
          detail?: string;
          retryAfterSeconds?: number;
      };

/** One line of the gate's record: who asked for what, and what the gate decided. */
export interface GateReceipt {
    at: string;
    method: string;
    path: string;
    allowed: boolean;
    error: GateError | null;
    badge: string | null;
    ownerAccount: string | null;
}

export interface ReceiptSink {
    write(receipt: GateReceipt): Promise<void>;
}

export interface GateOptions {
    network: 'testnet';
    /** Where agents and key bindings are read from. Concordium's hosted registry service unless set. */
    reader?: RegistryReader;
    require?: {
        /** Reserved. A signed request always needs a badge today. */
        badge?: boolean;
        /** Also check that the Agent Card still matches the hash pinned on chain. Costs a fetch; use it for payments. */
        cardHash?: boolean;
        owner?: OwnerFact[];
        /** The signer's chain must equal the chain the key was registered under, not only its family. */
        strictNamespace?: boolean;
    };
    /** Registries whose badges are accepted, as CAIP-10 contract ids. The Concordium testnet Agent Registry unless set. */
    trustedRegistries?: string[];
    trustedVerifiers?: { id: string; publicKeyHex: string }[];
    allowOwners?: string[];
    denyOwners?: string[];
    limitPerOwner?: { requests: number; perSeconds: number };
    nonceStore?: NonceStore;
    /** What to do when the registry cannot be reached. Refuse, unless the operator chooses to stay open. */
    onRegistryError?: 'deny' | 'allow-unverified';
    /** Shown to callers that are turned away, so they know where to get a badge. */
    linkUrl?: string;
    docsUrl?: string;
    receipts?: ReceiptSink;
    /** Clock in milliseconds. Tests pass their own. */
    now?: () => number;
}
