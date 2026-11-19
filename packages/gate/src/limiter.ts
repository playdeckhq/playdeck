// A token bucket per owner account. Keying by owner, not by key or badge, is the point: an abuser who makes a
// hundred keys still has one accountable owner and so one bucket.

interface Bucket {
    tokens: number;
    updatedAt: number;
}

/** Above this many owners, buckets that have refilled completely are forgotten. They would start full anyway. */
const PRUNE_ABOVE = 10_000;

export class OwnerLimiter {
    private readonly buckets = new Map<string, Bucket>();
    private readonly capacity: number;
    private readonly refillPerMs: number;

    constructor(limit: { requests: number; perSeconds: number }) {
        if (!(limit.requests >= 1) || !(limit.perSeconds > 0)) {
            throw new RangeError('limitPerOwner needs at least one request and a positive number of seconds');
        }
        this.capacity = limit.requests;
        this.refillPerMs = limit.requests / (limit.perSeconds * 1000);
    }

    /** Takes one request from the owner's bucket. Returns 0 when allowed, or the seconds to wait when it is empty. */
    take(owner: string, now: number): number {
        const bucket = this.buckets.get(owner) ?? { tokens: this.capacity, updatedAt: now };
        const tokens = Math.min(this.capacity, bucket.tokens + (now - bucket.updatedAt) * this.refillPerMs);
        if (tokens < 1) {
            this.buckets.set(owner, { tokens, updatedAt: now });
            return Math.max(1, Math.ceil((1 - tokens) / this.refillPerMs / 1000));
        }
        this.buckets.set(owner, { tokens: tokens - 1, updatedAt: now });
        if (this.buckets.size > PRUNE_ABOVE) this.prune(now);
        return 0;
    }

    private prune(now: number): void {
        for (const [owner, bucket] of this.buckets) {
            if (bucket.tokens + (now - bucket.updatedAt) * this.refillPerMs >= this.capacity) this.buckets.delete(owner);
        }
    }
}
