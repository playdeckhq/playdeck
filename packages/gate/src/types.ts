import type { Caip2, NonceStore, RegistryReader } from '@linkgate/core';

/** A fact about an agent's owner that a gate can ask for. The owner proves it once; the gate never sees the data behind it. */
export type OwnerFact = 'adult' | 'eu-residence' | 'eu-nationality';

/**
 * Who a door lets in, as the owner of the service set it.
 * - `anyone`: every lane the gate has open.
 * - `verified`: only a caller with a badge, so with an accountable owner on Concordium.
 * - `facts`: a badge, and the owner behind it proved every fact listed.
 * - `named`: only agents the owner named: a badge or owner account on the list, or a peer holding the owner's token.
 */
export type DoorLevel = 'anyone' | 'verified' | 'facts' | 'named';

export interface DoorRule {
    level: DoorLevel;
    /** For `facts`: what the caller's owner must have proved. All of them. */
    facts?: OwnerFact[];
    /** For `named`: the badges and Concordium owner accounts let in. */
    named?: string[];
    /** How old a proof may be, in days. 90 unless set. A proof says "proved on a date", never "true today". */
    maxProofAgeDays?: number;
    /**
     * Also let in agents whose person holds an Agent ID, read from BNB Chain. Off unless the owner chose it.
     * Such a caller has no badge: no owner on Concordium stands behind it and it has proved no fact, so a
     * `verified` or `facts` door takes it only by this choice. A `named` door takes it when the person's address
     * is on the list; a door open to `anyone` takes it either way.
     */
    agentId?: boolean;
}

/**
 * The person behind a caller on the Agent ID lane, as the ledger on BNB Chain names them. Nothing here comes
 * from Concordium and nothing here was checked there.
 */
export interface AgentIdPerson {
    /** The address that holds the credential and bound the key. Limits and deny lists are keyed by it. */
    owner: string;
    /** The agent's own key, which signed the request. */
    key: string;
    /** The chain the ledger was read on, as CAIP-2: `eip155:56` is BNB Chain, `eip155:97` its test network. */
    chain: Caip2;
    /** The ledger contract the binding was read from. */
    ledger: string;
    /**
     * What the ledger asks an owner to hold. `agent-id` only when it is the Agent ID contract on BNB Chain
     * itself; the test network has no Agent ID, so a ledger there rests on a stand-in and the record says so.
     */
    credential: 'agent-id' | 'test-stand-in';
}

/**
 * Reads from the ledger who stands behind a key. `null` when nobody does. Throws when the chain could not be
 * read, and the gate then refuses: a lane that opens in an outage would let in every key nobody vouched for.
 */
export type AgentIdLookup = (key: string) => Promise<AgentIdPerson | null>;

/** A proof of owner facts as the finder hands it to the gate, already checked against Concordium. */
export interface OwnerFactsProof {
    /** True only when every check against Concordium passed. */
    ok: boolean;
    /** The badge the proof was made for. The gate compares it with the caller's: a proof does not travel. */
    badge: string;
    /** The facts the proof's statements carry. */
    proves: OwnerFact[];
    /** When the record's anchor became final on Concordium. `null` when the anchor was not found. */
    provedOn: string | null;
    /** The transaction that anchors the record on Concordium. Receipts name it. */
    record: string;
    /** Where the proof was found: sent with the request, at the caller's well-known address, or by its registry pin. */
    source: 'request' | 'well-known' | 'pin';
    /** The first check that failed, when `ok` is false. */
    failed?: string;
}

export interface OwnerFactsCaller {
    badge: string;
    tokenId: bigint;
    ownerAccount: string;
    agentUri?: string;
}

/**
 * Finds and checks the proof of a caller's owner. `offered` means the door does not ask for a fact and only a
 * proof sent with the request is worth reading; `required` means look everywhere. `null` when there is none.
 * Throws only when the search itself could not be made.
 */
export type OwnerFactsLookup = (caller: OwnerFactsCaller, request: Request, why: 'required' | 'offered') => Promise<OwnerFactsProof | null>;

/** The owner facts a verdict relied on, or that came with the request and held. */
export interface ProvedOwnerFacts {
    proves: OwnerFact[];
    provedOn: string;
    record: string;
    source: OwnerFactsProof['source'];
}

/** What a door asks for. Sent with a refusal, so the caller learns what is missing. */
export interface DoorNeeds {
    level: DoorLevel;
    facts: OwnerFact[];
    maxProofAgeDays: number;
    /** On `owner_fact_stale`: the day the caller's proof was made. */
    provedOn?: string;
    /** Set when the door's owner also lets in agents whose person holds an Agent ID. */
    agentId?: true;
}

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
    /** Set when the owner's proof of facts was found, held and was made for this badge. */
    ownerFacts?: ProvedOwnerFacts;
    /**
     * The RFC 9530 Content-Digest of the request body the signature covered, read after the signature held. Unset
     * for a request with no body. It ties what happens after the gate to the exact bytes the badge's key signed.
     */
    requestDigest?: string;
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
    /** The caller sent a proof made for another agent's badge. */
    | 'owner_fact_wrong_badge'
    /** The proof is older than the door allows. */
    | 'owner_fact_stale'
    | 'owner_denied'
    | 'rate_limited'
    /** A bearer token that no peer of the owner holds, or one the owner revoked. */
    | 'bad_peer_token'
    /** A signed request with no badge, whose key no Agent ID holder stands behind on the ledger. */
    | 'agent_id_not_bound'
    | 'registry_unavailable'
    | 'verification_unavailable'
    /**
     * Never returned by the gate itself. A gateway that charges for calls writes it into the record for a caller
     * that passed every check here and was then asked to pay first.
     */
    | 'payment_required';

/** A caller the owner let in by a token they issued to it, instead of by a badge. */
export interface KnownPeer {
    id: string;
    /** What the owner called the peer when they issued the token. */
    name: string;
}

/**
 * Finds the peer a bearer token was issued to, for the service the request is addressed to. `null` when no live
 * token matches. Throws only when the lookup itself could not be made.
 */
export type PeerLookup = (token: string, request: Request) => Promise<KnownPeer | null>;

/**
 * Doors beside the badge. A request that carries a signature and a badge always takes the badge path, whatever
 * else it carries, so a caller with a badge is never judged by a weaker rule.
 */
export interface OpenLanes {
    /**
     * Callers that sign with an Ethereum-style key and carry no badge. The key is looked up on a ledger on BNB
     * Chain, where the holder of an Agent ID stood behind it with one call. This is a lane of its own: it says
     * a person with an Agent ID vouches for the key, and nothing about Concordium.
     */
    agentId?: AgentIdLookup;
    /** Callers with `Authorization: Bearer <token>`, where the token is one the owner issued. */
    peers?: PeerLookup;
    /**
     * Callers with no credentials at all. They are let through so the service can answer them, and the service
     * decides what they may ask; the gate only counts them.
     */
    public?: {
        limitPerCaller: { requests: number; perSeconds: number };
        /** What one caller is counted by, such as its address. */
        callerOf: (request: Request) => string;
    };
}

/** Which door a caller came through, as receipts and adapters name it. */
export type Lane = 'peer' | 'public' | 'agent-id';

/** What a line of the record says an Agent ID lane decision rested on, by what the ledger asks an owner to hold. */
export const AGENT_ID_RESTS_ON = {
    'agent-id': 'Agent ID (one per user, non-transferable), read from BNB Chain',
    'test-stand-in': 'a test stand-in for Agent ID, read from the BNB Chain test network',
} as const;

export type Verdict =
    | { allowed: true; level: 'verified'; agent: VerifiedAgent }
    | { allowed: true; level: 'peer'; peer: KnownPeer }
    | { allowed: true; level: 'public'; caller: string }
    | { allowed: true; level: 'agent-id'; person: AgentIdPerson }
    /** Let through without a check, because the registry was down and the operator chose to stay open. */
    | { allowed: true; level: 'unverified'; reason: 'registry_unavailable' }
    | {
          allowed: false;
          level: 'unlinked' | 'mismatch' | 'revoked' | 'denied' | 'limited' | 'unavailable';
          status: 401 | 403 | 429 | 503;
          error: GateError;
          detail?: string;
          retryAfterSeconds?: number;
          /** What the door asks for, when the caller was turned away for not meeting it. */
          needs?: DoorNeeds;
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
    /** Set only for a caller that came through an open lane. A badge caller's line has neither field. */
    level?: Lane;
    /** The peer's id, on a peer lane line whose token held. */
    peer?: string | null;
    /**
     * Set only on an Agent ID lane line whose key was found on the ledger: who stands behind the key, where that
     * was read, and in words what it rests on. `ownerAccount` stays empty on such a line: it names a Concordium
     * account, and this caller showed none.
     */
    person?: { owner: string; key: string; chain: string; ledger: string; restsOn: (typeof AGENT_ID_RESTS_ON)[keyof typeof AGENT_ID_RESTS_ON] };
    /** Set only on a badge line the gate let through, for a request with a body: the digest its signature covered. */
    requestDigest?: string;
    /** Set only when a door rule was in force: what it asked for, and what the decision rested on. */
    door?: {
        level: DoorLevel;
        facts?: OwnerFact[];
        /** The transaction anchoring the owner proof the decision relied on, and the day it was proved. */
        proof?: string;
        provedOn?: string;
        /**
         * Who stands behind what the decision rested on. A badge, its key binding and an owner proof are read
         * from Concordium. A peer token, and letting in a caller with no credentials, are this operator's word.
         * A key an Agent ID holder stands behind is read from BNB Chain, and from nowhere else.
         */
        basis: 'verified by Concordium' | 'asserted by the operator' | 'Agent ID read from BNB Chain' | 'Agent ID stand-in read from the BNB Chain test network';
    };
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
    /** Where a turned-away caller reads how its owner proves a fact. Left out, the refusal says it in words only. */
    ownerProofDocsUrl?: string;
    /** Where a turned-away caller reads how an Agent ID holder stands behind its key. A default is used unless set. */
    agentIdDocsUrl?: string;
    /**
     * The door rule for one request, when rules differ by what is asked or of whom. `null`: no rule beyond the
     * gate's own. Checked before `require.owner`. If it throws, the request is refused as unavailable.
     */
    door?: (request: Request) => Promise<DoorRule | null> | DoorRule | null;
    /** Finds and checks a caller's owner proof. Without it, a door that asks for a fact refuses everyone. */
    ownerFacts?: OwnerFactsLookup;
    /** Off unless set: then only a caller with a badge passes. */
    lanes?: OpenLanes;
    receipts?: ReceiptSink;
    /** Clock in milliseconds. Tests pass their own. */
    now?: () => number;
}
