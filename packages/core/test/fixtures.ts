import type { AgentRecord, ExternalKey, KeyBinding } from '../src/types';

/** A real testnet record (agent 993), read on 18 Nov 2026. It belongs to another team; we only read it. */
export const OWNER = '3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3';
export const BADGE = 'JyP9Y8gHmf4U8QPMm1TkT';
export const UNCOMPRESSED =
    '04fe1d7054fc08b866a3db751a91d6e1088f3f3d6c225ab13941482dc88dee3d99884078abdce48b4dba9c5671059e6165717325641ade4f57581aee80d684eab0';
export const COMPRESSED = '02fe1d7054fc08b866a3db751a91d6e1088f3f3d6c225ab13941482dc88dee3d99';
export const EVM_ADDRESS = '0x6b0f4651ed42893ab58139938175e4a69f175f25';

export const AGENT_KEY: ExternalKey = { namespace: 'eip155:8453', keyType: 'secp256k1-uncompressed', publicKeyHex: UNCOMPRESSED };
export const BOUND_KEY: ExternalKey = { namespace: 'eip155:8453', keyType: 'secp256k1-compressed', publicKeyHex: COMPRESSED };

export const AGENT: AgentRecord = {
    network: 'testnet',
    tokenId: 993n,
    badge: BADGE,
    ownerAccount: OWNER,
    agentUri: 'https://ccd-facilitator.fizzl.eu/.well-known/agent-card.json',
    metadataHashHex: '2e42a59886854fc7b67c0ccc28bdf9b0487bd3ddea4610f269d6d4e54e5e47c1',
    externalKey: AGENT_KEY,
    agentWallet: OWNER,
    status: 'Active',
};

export const BINDING: KeyBinding = {
    owner: OWNER,
    key: BOUND_KEY,
    proofScheme: 'ethereum-personal-sign',
    status: 'Active',
    lastUpdated: '2026-11-02T21:59:14.765+00:00',
};

/** The registry service's own JSON for the same agent, as returned by `agent_of`. */
export const AGENT_JSON = {
    network: 'testnet',
    token_address: BADGE,
    token_id: '993',
    token_id_u64: 993,
    owner_account: OWNER,
    agent_uri: 'https://ccd-facilitator.fizzl.eu/.well-known/agent-card.json',
    metadata_hash_hex: '2e42a59886854fc7b67c0ccc28bdf9b0487bd3ddea4610f269d6d4e54e5e47c1',
    external_reference: {
        contract_address: { index: 12801, subindex: 0 },
        kind: 'Cis8',
        key: { namespace: 'eip155:8453', key_type: 'secp256k1-uncompressed', public_key_hex: UNCOMPRESSED },
    },
    agent_wallet: OWNER,
    status: 'Active',
    registered_at: '2026-11-02T21:23:10.765+00:00',
};

export const BINDING_JSON = {
    network: 'testnet',
    owner: OWNER,
    external_key: { namespace: 'eip155:8453', key_type: 'secp256k1-compressed', public_key_hex: COMPRESSED },
    proof_scheme: 'ethereum-personal-sign',
    metadata: [{ key: 'external_address', value: EVM_ADDRESS }],
    status: 'Active',
    last_updated: '2026-11-02T21:59:14.765+00:00',
};
