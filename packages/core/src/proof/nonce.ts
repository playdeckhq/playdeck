/** Raised when a nonce cannot be recorded. The caller must refuse the request, because an unrecorded nonce can be replayed. */
export class NonceStoreError extends Error {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = 'NonceStoreError';
    }
}

/**
 * Remembers each nonce for as long as its signature could still be accepted, so a captured request cannot be sent
 * a second time. The shape matches the ERC-8128 library's store, so one store serves both signature schemes.
 */
export interface NonceStore {
    /** Records `key` for `ttlSeconds`. Resolves `false` when the key is already recorded: the request is a replay. */
    consume(key: string, ttlSeconds: number): Promise<boolean>;
}

export interface MemoryNonceStoreOptions {
    maxEntries?: number;
    /** Clock in milliseconds. Tests pass their own. */
    now?: () => number;
}

// A signature is valid for five minutes at most, so this bounds memory at a steady rate of over 300 signed
// requests a second before the store starts refusing.
const DEFAULT_MAX_ENTRIES = 100_000;

/**
 * Nonces kept in this process's memory. That is enough for one server process. Several processes behind one
 * address need a store they all share, or a request accepted by one can be replayed against another.
 */
export class MemoryNonceStore implements NonceStore {
    private readonly expiries = new Map<string, number>();
    private readonly maxEntries: number;
    private readonly now: () => number;

    constructor(options: MemoryNonceStoreOptions = {}) {
        this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
        this.now = options.now ?? (() => Date.now());
    }

    async consume(key: string, ttlSeconds: number): Promise<boolean> {
        const now = this.now();
        const expiry = this.expiries.get(key);
        if (expiry !== undefined && expiry > now) return false;

        if (this.expiries.size >= this.maxEntries) {
            this.dropExpired(now);
            // Every remaining nonce is still live. Evicting one would let its request be replayed, so the only
            // safe answer is to refuse new requests until some expire.
            if (this.expiries.size >= this.maxEntries) {
                throw new NonceStoreError(`nonce store is full (${this.maxEntries} live nonces)`);
            }
        }
        this.expiries.set(key, now + Math.max(ttlSeconds, 0) * 1000);
        return true;
    }

    private dropExpired(now: number): void {
        for (const [key, expiry] of this.expiries) {
            if (expiry <= now) this.expiries.delete(key);
        }
    }
}
