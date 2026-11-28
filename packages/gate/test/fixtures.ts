import { ed25519 } from '@noble/curves/ed25519.js';
import {
    BADGE_HEADER,
    RegistryError,
    signEthereumRequest,
    signSolanaRequest,
    type AgentRecord,
    type CardCheck,
    type ExternalKey,
    type KeyBinding,
    type RegistryReader,
} from '@linkgate/core';
import { privateKeyToAccount } from 'viem/accounts';

// The first two accounts of the standard development mnemonic. Public keys that hold nothing.
export const ETH_ACCOUNT = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
export const OTHER_ETH_ACCOUNT = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
export const BASE_SEPOLIA = 84532;

const SOLANA_SECRET = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const SOLANA_PUBLIC = ed25519.getPublicKey(SOLANA_SECRET);
export const SOLANA_CHAIN = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';

export const OWNER = '3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s';
export const OTHER_OWNER = '3PCgZjfKpq2RGZzoBrqwqJKuZkrr6Y7Ztiu9pyf2QQB9wN2BsL';
export const ETH_BADGE = 'JyP9YJXsY5RunpKRBn7WL';
export const SOLANA_BADGE = 'JyP9Y8gHmf4U8QPMm1TkT';
export const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';

const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

export const ETH_KEY: ExternalKey = { namespace: 'eip155:84532', keyType: 'secp256k1-uncompressed', publicKeyHex: ETH_ACCOUNT.publicKey.slice(2) };
export const SOLANA_KEY: ExternalKey = { namespace: SOLANA_CHAIN, keyType: 'ed25519', publicKeyHex: hex(SOLANA_PUBLIC) };

export function agent(overrides: Partial<AgentRecord> = {}): AgentRecord {
    return { network: 'testnet', tokenId: 1258n, badge: ETH_BADGE, ownerAccount: OWNER, externalKey: ETH_KEY, status: 'Active', ...overrides };
}

/** A registry held in memory. Every part of it can be changed by a test, and it can be switched off. */
export class FakeRegistry implements RegistryReader {
    agents = new Map<string, AgentRecord>();
    bindings = new Map<string, KeyBinding>();
    card: CardCheck = { fetched: true, hashMatches: true, issues: [] };
    down = false;
    /** Badges the registry cannot decode. A real one answers these with an error, not with "no such agent". */
    malformed = new Set<string>();

    constructor() {
        this.add(agent());
        this.add(agent({ tokenId: 1259n, badge: SOLANA_BADGE, externalKey: SOLANA_KEY }));
    }

    add(record: AgentRecord): void {
        this.agents.set(record.badge, record);
        if (record.externalKey !== undefined) {
            this.bindings.set(record.externalKey.publicKeyHex, {
                owner: record.ownerAccount,
                key: record.externalKey,
                proofScheme: 'test',
                status: 'Active',
            });
        }
    }

    private check(): void {
        if (this.down) throw new RegistryError('REGISTRY_UNAVAILABLE', 'registry switched off by the test');
    }

    async agentOf(tokenId: bigint): Promise<AgentRecord | null> {
        this.check();
        return [...this.agents.values()].find((record) => record.tokenId === tokenId) ?? null;
    }

    async agentByBadge(badge: string): Promise<AgentRecord | null> {
        this.check();
        if (this.malformed.has(badge)) throw new RegistryError('REGISTRY_REJECTED', 'invalid checksum');
        return this.agents.get(badge) ?? null;
    }

    async agentByExternalKey(key: ExternalKey): Promise<AgentRecord | null> {
        this.check();
        return [...this.agents.values()].find((record) => record.externalKey?.publicKeyHex === key.publicKeyHex) ?? null;
    }

    async ownerOfKey(key: ExternalKey): Promise<KeyBinding | null> {
        this.check();
        return this.bindings.get(key.publicKeyHex) ?? null;
    }

    async cardCheck(): Promise<CardCheck> {
        this.check();
        return this.card;
    }
}

export const CREATED = 1792544874;
export const NOW = (): number => CREATED * 1000;

export interface Call {
    url?: string;
    method?: string;
    body?: string;
    badge?: string | null;
    account?: typeof ETH_ACCOUNT;
    created?: number;
}

/** A request signed with the Ethereum test key, carrying the badge header unless told not to. */
export function ethCall(call: Call = {}): Promise<Request> {
    const headers = new Headers(call.body === undefined ? {} : { 'Content-Type': 'application/json' });
    if (call.badge !== null) headers.set(BADGE_HEADER, call.badge ?? ETH_BADGE);
    const request = new Request(call.url ?? 'https://api.example.com/v1/report?week=47', {
        method: call.method ?? (call.body === undefined ? 'GET' : 'POST'),
        headers,
        ...(call.body === undefined ? {} : { body: call.body }),
    });
    return signEthereumRequest(request, call.account ?? ETH_ACCOUNT, BASE_SEPOLIA, { created: call.created ?? CREATED });
}

/** A request signed with the Solana test key. */
export function solanaCall(call: Call = {}): Promise<Request> {
    const headers = new Headers({ [BADGE_HEADER]: call.badge ?? SOLANA_BADGE });
    const request = new Request(call.url ?? 'https://api.example.com/v1/report?week=47', {
        method: call.method ?? (call.body === undefined ? 'GET' : 'POST'),
        headers,
        ...(call.body === undefined ? {} : { body: call.body }),
    });
    return signSolanaRequest(
        request,
        { chain: SOLANA_CHAIN, publicKey: SOLANA_PUBLIC, sign: (message) => ed25519.sign(message, SOLANA_SECRET) },
        { now: () => (call.created ?? CREATED) * 1000 }
    );
}
