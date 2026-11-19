import { describe, expect, it } from 'vitest';

import { MemoryNonceStore, NonceStoreError } from '../src/proof/nonce';

describe('MemoryNonceStore', () => {
    it('accepts a nonce once and refuses it the second time', async () => {
        const store = new MemoryNonceStore();
        expect(await store.consume('key:nonce', 60)).toBe(true);
        expect(await store.consume('key:nonce', 60)).toBe(false);
        expect(await store.consume('key:other', 60)).toBe(true);
    });

    it('lets a nonce be used again once its time has passed', async () => {
        let now = 1_000_000;
        const store = new MemoryNonceStore({ now: () => now });
        expect(await store.consume('n', 60)).toBe(true);
        now += 59_999;
        expect(await store.consume('n', 60)).toBe(false);
        now += 1;
        expect(await store.consume('n', 60)).toBe(true);
    });

    it('refuses new nonces when it is full of live ones, and makes room when they expire', async () => {
        let now = 0;
        const store = new MemoryNonceStore({ maxEntries: 2, now: () => now });
        await store.consume('a', 60);
        await store.consume('b', 60);
        await expect(store.consume('c', 60)).rejects.toBeInstanceOf(NonceStoreError);
        now = 61_000;
        expect(await store.consume('c', 60)).toBe(true);
    });
});
