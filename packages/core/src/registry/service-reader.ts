import type {
    AgentRecord,
    CardCheck,
    ExternalKey,
    KeyBinding,
    KeyType,
    Network,
    RegistrationStatus,
    RegistryReader,
} from '../types';

const DEFAULT_BASE_URL = 'https://agent-registry-mcp.concordium.com';

/** Contract addresses of the official registries. A badge from any other contract is not trusted by default. */
export const REGISTRIES = {
    testnet: {
        caip2: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
        cis8004: { index: 12802, subindex: 0 },
        cis8: { index: 12801, subindex: 0 },
    },
} as const satisfies Record<Network, unknown>;

export type RegistryErrorCode = 'REGISTRY_UNAVAILABLE' | 'REGISTRY_BAD_RESPONSE' | 'REGISTRY_REJECTED';

export class RegistryError extends Error {
    readonly code: RegistryErrorCode;

    constructor(code: RegistryErrorCode, message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = 'RegistryError';
        this.code = code;
    }
}

export interface ServiceReaderOptions {
    baseUrl?: string;
    network?: Network;
    fetch?: typeof fetch;
    /** How long a found record is reused. A revocation can go unnoticed for this long. */
    positiveTtlMs?: number;
    negativeTtlMs?: number;
    maxCacheEntries?: number;
    maxRetries?: number;
    timeoutMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
}

export interface Registration {
    tokenId: bigint;
    txHash: string;
    timestamp: string;
}

type Json = Record<string, unknown>;

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
const MAX_BACKOFF_MS = 2_000;
const KEY_TYPES: readonly KeyType[] = ['secp256k1-compressed', 'secp256k1-uncompressed', 'ed25519'];

function isJson(value: unknown): value is Json {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireJson(value: unknown, what: string): Json {
    if (!isJson(value)) throw new RegistryError('REGISTRY_BAD_RESPONSE', `${what} is not an object`);
    return value;
}

function requireString(source: Json, key: string, what: string): string {
    const value = source[key];
    if (typeof value !== 'string' || value.length === 0) {
        throw new RegistryError('REGISTRY_BAD_RESPONSE', `${what}.${key} is missing`);
    }
    return value;
}

function optionalString(source: Json, key: string): string | undefined {
    const value = source[key];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function requireStatus(source: Json, what: string): RegistrationStatus {
    const value = source['status'];
    if (value !== 'Active' && value !== 'Revoked') {
        throw new RegistryError('REGISTRY_BAD_RESPONSE', `${what}.status is neither Active nor Revoked`);
    }
    return value;
}

function parseKey(value: unknown, what: string): ExternalKey {
    const source = requireJson(value, what);
    const namespace = requireString(source, 'namespace', what);
    const keyType = requireString(source, 'key_type', what);
    if (!namespace.includes(':')) {
        throw new RegistryError('REGISTRY_BAD_RESPONSE', `${what}.namespace is not a chain identifier`);
    }
    if (!KEY_TYPES.includes(keyType as KeyType)) {
        throw new RegistryError('REGISTRY_BAD_RESPONSE', `${what}.key_type "${keyType}" is not supported`);
    }
    return {
        namespace: namespace as ExternalKey['namespace'],
        keyType: keyType as KeyType,
        publicKeyHex: requireString(source, 'public_key_hex', what).toLowerCase(),
    };
}

function keyArgument(key: ExternalKey): Json {
    return { namespace: key.namespace, key_type: key.keyType, public_key_hex: key.publicKeyHex };
}

function defaultSleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Reads the registries through Concordium's hosted registry service. It holds no keys and sends none. */
export class ServiceReader implements RegistryReader {
    private readonly baseUrl: string;
    private readonly network: Network;
    private readonly fetchImpl: typeof fetch;
    private readonly positiveTtlMs: number;
    private readonly negativeTtlMs: number;
    private readonly maxCacheEntries: number;
    private readonly maxRetries: number;
    private readonly timeoutMs: number;
    private readonly now: () => number;
    private readonly sleep: (ms: number) => Promise<void>;
    private readonly cache = new Map<string, { expires: number; value: unknown }>();

    constructor(options: ServiceReaderOptions = {}) {
        this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
        this.network = options.network ?? 'testnet';
        this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
        this.positiveTtlMs = options.positiveTtlMs ?? 60_000;
        this.negativeTtlMs = options.negativeTtlMs ?? 15_000;
        this.maxCacheEntries = options.maxCacheEntries ?? 1_000;
        this.maxRetries = options.maxRetries ?? 2;
        this.timeoutMs = options.timeoutMs ?? 10_000;
        this.now = options.now ?? Date.now;
        this.sleep = options.sleep ?? defaultSleep;
    }

    async agentOf(tokenId: bigint): Promise<AgentRecord | null> {
        const result = await this.tool('agent_of', { token_id: tokenId.toString() });
        return result === null ? null : this.toAgent(result);
    }

    async agentByBadge(badge: string): Promise<AgentRecord | null> {
        const result = await this.tool('agent_by_token_address', { token_address: badge });
        return result === null ? null : this.toAgent(result);
    }

    async agentByExternalKey(key: ExternalKey): Promise<AgentRecord | null> {
        const result = await this.tool('agent_by_external_reference', {
            external_reference: { contract_address: REGISTRIES[this.network].cis8, kind: 'Cis8', key: keyArgument(key) },
        });
        return result === null ? null : this.toAgent(result);
    }

    async ownerOfKey(key: ExternalKey): Promise<KeyBinding | null> {
        const result = await this.tool('owner_of_key', { external_key: keyArgument(key) });
        if (result === null) return null;
        const source = requireJson(result, 'owner_of_key');
        const lastUpdated = optionalString(source, 'last_updated');
        return {
            owner: requireString(source, 'owner', 'owner_of_key'),
            key: parseKey(source['external_key'], 'owner_of_key.external_key'),
            proofScheme: requireString(source, 'proof_scheme', 'owner_of_key'),
            status: requireStatus(source, 'owner_of_key'),
            ...(lastUpdated === undefined ? {} : { lastUpdated }),
        };
    }

    async cardCheck(badge: string): Promise<CardCheck> {
        const url = `${this.baseUrl}/v1/check-badge/${encodeURIComponent(badge)}?network=${this.network}`;
        const cached = this.cacheGet(url);
        if (cached !== undefined) return cached as CardCheck;

        const response = await this.request(url, { method: 'GET', headers: { Accept: 'application/json' } });
        const body = requireJson(await this.readJson(response), 'check-badge');
        // 400, 404 and 409 mean "malformed", "no such agent" and "revoked". The agent lookup reports those; here they
        // only mean that there is no card comparison to show.
        if (!response.ok) {
            return { fetched: false, hashMatches: null, issues: [optionalString(body, 'message') ?? `HTTP ${response.status}`] };
        }
        const checks = isJson(body['checks']) ? body['checks'] : {};
        const fetched = checks['card_fetched'] === true;
        const matches = checks['hash_matches_on_chain'];
        const issues = Array.isArray(body['issues'])
            ? body['issues'].map((issue) => (typeof issue === 'string' ? issue : JSON.stringify(issue)))
            : [];
        const result: CardCheck = { fetched, hashMatches: fetched && typeof matches === 'boolean' ? matches : null, issues };
        this.cacheSet(url, result, this.positiveTtlMs);
        return result;
    }

    /** Newest registrations first. Needs the registry's indexer, so it can fail while lookups still work. */
    async recentRegistrations(limit: number): Promise<Registration[]> {
        const result = requireJson(await this.tool('recent_registrations', { limit }), 'recent_registrations');
        const events = Array.isArray(result['events']) ? result['events'] : [];
        return events.filter(isJson).map((event) => ({
            tokenId: BigInt(this.requireTokenId(event, 'recent_registrations.events')),
            txHash: requireString(event, 'tx_hash', 'recent_registrations.events'),
            timestamp: requireString(event, 'timestamp', 'recent_registrations.events'),
        }));
    }

    private requireTokenId(source: Json, what: string): string {
        const value = source['token_id'];
        if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
        if (typeof value === 'string' && /^[0-9]+$/.test(value)) return value;
        throw new RegistryError('REGISTRY_BAD_RESPONSE', `${what}.token_id is not a whole number`);
    }

    private toAgent(value: unknown): AgentRecord {
        const source = requireJson(value, 'agent');
        const reference = source['external_reference'];
        const agentUri = optionalString(source, 'agent_uri');
        const metadataHashHex = optionalString(source, 'metadata_hash_hex');
        const agentWallet = optionalString(source, 'agent_wallet');
        const registeredAt = optionalString(source, 'registered_at');
        return {
            network: this.network,
            tokenId: BigInt(this.requireTokenId(source, 'agent')),
            badge: requireString(source, 'token_address', 'agent'),
            ownerAccount: requireString(source, 'owner_account', 'agent'),
            status: requireStatus(source, 'agent'),
            ...(agentUri === undefined ? {} : { agentUri }),
            ...(metadataHashHex === undefined ? {} : { metadataHashHex }),
            ...(agentWallet === undefined ? {} : { agentWallet }),
            ...(registeredAt === undefined ? {} : { registeredAt }),
            ...(isJson(reference) && reference['kind'] === 'Cis8'
                ? { externalKey: parseKey(reference['key'], 'agent.external_reference.key') }
                : {}),
        };
    }

    private async tool(name: string, args: Json): Promise<unknown> {
        const payload = { name, arguments: { ...args, network: this.network } };
        const cacheKey = JSON.stringify(payload);
        const cached = this.cacheGet(cacheKey);
        if (cached !== undefined) return cached;

        const response = await this.request(`${this.baseUrl}/mcp`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: payload }),
        });
        if (!response.ok) {
            throw new RegistryError('REGISTRY_UNAVAILABLE', `registry answered HTTP ${response.status} for ${name}`);
        }
        const envelope = requireJson(await this.readJson(response), `${name} response`);
        if (isJson(envelope['error'])) {
            throw new RegistryError('REGISTRY_REJECTED', `${name}: ${optionalString(envelope['error'], 'message') ?? 'rejected'}`);
        }
        const result = requireJson(envelope['result'], `${name} result`);
        const first = Array.isArray(result['content']) ? result['content'][0] : undefined;
        const text = isJson(first) ? optionalString(first, 'text') : undefined;
        if (text === undefined) throw new RegistryError('REGISTRY_BAD_RESPONSE', `${name} returned no text content`);
        if (result['isError'] === true) throw new RegistryError('REGISTRY_REJECTED', `${name}: ${text}`);

        let value: unknown;
        try {
            value = JSON.parse(text);
        } catch (cause) {
            throw new RegistryError('REGISTRY_BAD_RESPONSE', `${name} returned text that is not JSON`, { cause });
        }
        this.cacheSet(cacheKey, value, value === null ? this.negativeTtlMs : this.positiveTtlMs);
        return value;
    }

    private async request(url: string, init: RequestInit): Promise<Response> {
        let lastError: unknown;
        for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
            try {
                const response = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
                if (!RETRYABLE_STATUS.has(response.status) || attempt === this.maxRetries) return response;
                const retryAfterSeconds = Number(response.headers.get('retry-after'));
                const wait = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? retryAfterSeconds * 1_000 : 300 * (attempt + 1);
                await this.sleep(Math.min(wait, MAX_BACKOFF_MS));
            } catch (error) {
                lastError = error;
                if (attempt === this.maxRetries) break;
                await this.sleep(300 * (attempt + 1));
            }
        }
        throw new RegistryError('REGISTRY_UNAVAILABLE', `registry could not be reached at ${new URL(url).host}`, { cause: lastError });
    }

    /** The service answers either plain JSON or one server-sent event whose `data:` line carries the JSON. */
    private async readJson(response: Response): Promise<unknown> {
        const text = (await response.text()).trim();
        const raw = text.startsWith('{')
            ? text
            : text
                  .split('\n')
                  .filter((line) => line.startsWith('data:'))
                  .map((line) => line.slice('data:'.length).trim())
                  .pop();
        if (raw === undefined || raw.length === 0) {
            throw new RegistryError('REGISTRY_BAD_RESPONSE', 'registry returned an empty body');
        }
        try {
            return JSON.parse(raw) as unknown;
        } catch (cause) {
            throw new RegistryError('REGISTRY_BAD_RESPONSE', 'registry returned a body that is not JSON', { cause });
        }
    }

    private cacheGet(key: string): unknown {
        const entry = this.cache.get(key);
        if (entry === undefined) return undefined;
        if (entry.expires <= this.now()) {
            this.cache.delete(key);
            return undefined;
        }
        return entry.value;
    }

    private cacheSet(key: string, value: unknown, ttlMs: number): void {
        if (this.cache.size >= this.maxCacheEntries) {
            const oldest = this.cache.keys().next();
            if (!oldest.done) this.cache.delete(oldest.value);
        }
        this.cache.set(key, { expires: this.now() + ttlMs, value });
    }
}
