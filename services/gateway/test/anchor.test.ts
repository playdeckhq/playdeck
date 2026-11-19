import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { GateReceipt } from '@linkgate/gate/web';
import { describe, expect, it } from 'vitest';

import { anchorHead, anchorText, checkAnchors, readAnchors, readReceipts, type AnchorChain } from '../src/anchor';
import { FileReceipts, parseReceipts } from '../src/receipts';

const NOW = (): number => Date.parse('2026-11-19T12:00:00.000Z');

/** A chain held in memory: what was registered under which transaction. */
class FakeChain implements AnchorChain {
    data = new Map<string, Uint8Array>();

    async register(data: Uint8Array): Promise<string> {
        const transaction = `tx-${this.data.size + 1}`;
        this.data.set(transaction, data);
        return transaction;
    }

    async registered(transaction: string): Promise<Uint8Array | null> {
        return this.data.get(transaction) ?? null;
    }
}

const receipt = (second: number): GateReceipt => ({
    at: `2026-11-19T10:00:${String(second).padStart(2, '0')}.000Z`,
    method: 'POST',
    path: '/api/persona/3c000ac7-9ca4-493c-8d8e-89cdc5d45b60/a2a/v1',
    allowed: second % 2 === 0,
    error: second % 2 === 0 ? null : 'agent_proof_required',
    badge: null,
    ownerAccount: null,
});

async function setup(receipts: number) {
    const folder = await mkdtemp(join(tmpdir(), 'anchor-'));
    const files = { receiptsFile: join(folder, 'receipts.jsonl'), anchorsFile: join(folder, 'receipts-anchors.jsonl') };
    const sink = await FileReceipts.open(files.receiptsFile);
    for (let second = 0; second < receipts; second += 1) await sink.write(receipt(second));
    return { ...files, sink, chain: new FakeChain() };
}

describe('anchoring the receipt file', () => {
    it('puts the newest hash and the number of receipts on chain, and writes the anchor down', async () => {
        const { sink: _sink, ...options } = await setup(3);
        const anchor = await anchorHead({ ...options, now: NOW });

        const receipts = await readReceipts(options.receiptsFile);
        expect(anchor).toEqual({ at: '2026-11-19T12:00:00.000Z', head: receipts[2]?.hash, count: 3, transaction: 'tx-1' });
        expect(new TextDecoder().decode(options.chain.data.get('tx-1'))).toBe(`playdeck-receipts-v1 3 ${receipts[2]?.hash}`);
        expect(await readAnchors(options.anchorsFile)).toEqual([anchor]);
    });

    it('fits what Concordium lets one transaction register', async () => {
        // The limit is 256 bytes. A count of a billion still fits with room to spare.
        expect(new TextEncoder().encode(anchorText('f'.repeat(64), 1_000_000_000)).length).toBeLessThan(256);
    });

    it('makes no second anchor while nothing new was written', async () => {
        const { sink: _sink, ...options } = await setup(2);
        await anchorHead(options);
        expect(await anchorHead(options)).toBeNull();
        expect(options.chain.data.size).toBe(1);
    });

    it('anchors again once there are new receipts', async () => {
        const { sink, ...options } = await setup(2);
        await anchorHead(options);
        await sink.write(receipt(2));
        const second = await anchorHead(options);
        expect(second?.count).toBe(3);
        expect(await readAnchors(options.anchorsFile)).toHaveLength(2);
    });

    it('has nothing to do for an empty or missing file', async () => {
        const { sink: _sink, ...options } = await setup(0);
        expect(await anchorHead(options)).toBeNull();
        expect(options.chain.data.size).toBe(0);
    });

    it('refuses to anchor a file that was edited', async () => {
        const { sink: _sink, ...options } = await setup(3);
        const lines = parseReceipts(await readFile(options.receiptsFile, 'utf8'));
        // The first line is rewritten to say something else was decided at another time. Its hash is left as it was.
        const edited = lines.map((line, index) => (index === 0 ? { ...line, at: '2026-11-19T09:00:00.000Z' } : line));
        await writeFile(options.receiptsFile, edited.map((line) => JSON.stringify(line)).join('\n') + '\n');
        await expect(anchorHead(options)).rejects.toThrow('does not hold together');
        expect(options.chain.data.size).toBe(0);
    });
});

describe('checking anchors', () => {
    it('finds an untouched file and its anchors in agreement', async () => {
        const { sink, ...options } = await setup(2);
        await anchorHead(options);
        await sink.write(receipt(2));
        await anchorHead(options);

        const checks = await checkAnchors(await readReceipts(options.receiptsFile), await readAnchors(options.anchorsFile), options.chain);
        expect(checks.map((check) => [check.inFile, check.onChain])).toEqual([
            [true, true],
            [true, true],
        ]);
    });

    it('shows when the file was rewritten after it was anchored', async () => {
        const { sink: _sink, ...options } = await setup(3);
        await anchorHead(options);

        // Someone drops the last receipt and writes a consistent chain of two in its place.
        const rewritten = join(options.receiptsFile, '..', 'rewritten.jsonl');
        const fresh = await FileReceipts.open(rewritten);
        await fresh.write(receipt(0));
        await fresh.write(receipt(1));

        const [check] = await checkAnchors(await readReceipts(rewritten), await readAnchors(options.anchorsFile), options.chain);
        expect(check?.inFile).toBe(false);
        expect(check?.onChain).toBe(true);
    });

    it('shows when an anchor names a transaction that does not carry it', async () => {
        const { sink: _sink, ...options } = await setup(2);
        const anchor = await anchorHead(options);
        if (anchor === null) throw new Error('expected an anchor');
        options.chain.data.set(anchor.transaction, new TextEncoder().encode(anchorText('0'.repeat(64), 2)));
        const forged = { ...anchor, transaction: 'tx-that-never-was' };

        const checks = await checkAnchors(await readReceipts(options.receiptsFile), [anchor, forged], options.chain);
        expect(checks.map((check) => check.onChain)).toEqual([false, false]);
    });
});
