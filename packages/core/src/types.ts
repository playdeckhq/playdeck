export type Network = 'testnet';

export type Caip2 = `${string}:${string}`;

export type KeyType = 'secp256k1-compressed' | 'secp256k1-uncompressed' | 'ed25519';

export interface ExternalKey {
    namespace: Caip2;
    keyType: KeyType;
    publicKeyHex: string;
}

export type RegistrationStatus = 'Active' | 'Revoked';

export interface AgentRecord {
    network: Network;
    tokenId: bigint;
    /** Base58Check token address of the agent's CIS-8004 NFT. This string is the badge. */
    badge: string;
    ownerAccount: string;
    agentUri?: string;
    metadataHashHex?: string;
    externalKey?: ExternalKey;
    agentWallet?: string;
    status: RegistrationStatus;
    registeredAt?: string;
}

export interface KeyBinding {
    owner: string;
    key: ExternalKey;
    proofScheme: string;
    status: RegistrationStatus;
    lastUpdated?: string;
}

export interface CardCheck {
    fetched: boolean;
    /** `null` when the comparison could not be made, for example when the agent has no card yet. */
    hashMatches: boolean | null;
    issues: string[];
}

export interface RegistryReader {
    agentOf(tokenId: bigint): Promise<AgentRecord | null>;
    agentByBadge(badge: string): Promise<AgentRecord | null>;
    agentByExternalKey(key: ExternalKey): Promise<AgentRecord | null>;
    ownerOfKey(key: ExternalKey): Promise<KeyBinding | null>;
    cardCheck(badge: string): Promise<CardCheck>;
}

export type CheckLevel = 'verified' | 'registered' | 'broken' | 'revoked' | 'not_found' | 'invalid';

export interface CheckLine {
    id: 'agent_found' | 'agent_active' | 'key_linked' | 'binding_active' | 'same_owner' | 'card_hash';
    /** `null` means the check did not apply or could not be made. */
    ok: boolean | null;
    detail?: string;
}

export interface AgentCheck {
    query: string;
    level: CheckLevel;
    agent?: AgentRecord;
    binding?: KeyBinding;
    /** Address derived from the bound key. Never taken from a card or from registry metadata. */
    derivedAddress?: string;
    lines: CheckLine[];
    checkedAt: string;
}
