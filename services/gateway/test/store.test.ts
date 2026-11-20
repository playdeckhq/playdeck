import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { FileLogStore, TableLogStore } from '../src/store';

/** A stand-in for the table behind Supabase's REST interface: rows in order, pages on request. */
function fakeTable(rows: { name: string; line: string }[] = [], options: { failAppend?: boolean } = {}) {
    const calls: { method: string; url: string; range: string | null; body: string | undefined }[] = [];
    const fetchLike = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const headers = new Headers(init?.headers);
        calls.push({ method, url, range: headers.get('Range'), body: init?.body as string | undefined });
        if (headers.get('apikey') === null || headers.get('Authorization') === null) return new Response('no key', { status: 401 });
        if (method === 'POST') {
            if (options.failAppend) return new Response('{"message":"down"}', { status: 503 });
            rows.push(JSON.parse(init?.body as string) as { name: string; line: string });
            return new Response(null, { status: 201 });
        }
        const query = new URL(url).searchParams;
        const name = query.get('name')?.replace(/^eq\./, '');
        const [from = 0, to = 999] = (headers.get('Range') ?? '0-999').split('-').map(Number);
        const matching = rows.filter((row) => row.name === name);
        if (from > 0 && from >= matching.length) return new Response(null, { status: 416 });
        return Response.json(matching.slice(from, to + 1).map((row) => ({ line: row.line })));
    }) as typeof fetch;
    return { rows, calls, fetch: fetchLike };
}

const store = (table: ReturnType<typeof fakeTable>) => new TableLogStore({ url: 'https://ref.supabase.co/', key: 'service-key', fetch: table.fetch });

describe('the file store', () => {
    it('reads nothing for a log that is not there yet, and makes the folder on the first append', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'gate-store-'));
        const file = join(folder, 'deeper', 'log.jsonl');
        const files = new FileLogStore();
        expect(await files.read(file)).toBe('');
        await files.append(file, '{"a":1}');
        await files.append(file, '{"a":2}');
        expect(await files.read(file)).toBe('{"a":1}\n{"a":2}\n');
        expect(await readFile(file, 'utf8')).toBe('{"a":1}\n{"a":2}\n');
    });
});

describe('the table store', () => {
    it('gives back the lines of one log, in order, as the text a file would hold', async () => {
        const table = fakeTable([
            { name: 'receipts', line: '{"n":1}' },
            { name: 'anchors', line: '{"anchor":true}' },
            { name: 'receipts', line: '{"n":2}' },
        ]);
        expect(await store(table).read('receipts')).toBe('{"n":1}\n{"n":2}\n');
        expect(await store(table).read('anchors')).toBe('{"anchor":true}\n');
        expect(await store(table).read('nothing')).toBe('');
        expect(table.calls[0]?.url).toContain('/rest/v1/gate_log?');
        expect(table.calls[0]?.url).toContain('order=position.asc');
    });

    it('reads a long log page by page', async () => {
        const table = fakeTable(Array.from({ length: 2345 }, (_, index) => ({ name: 'receipts', line: String(index) })));
        const text = await store(table).read('receipts');
        expect(text.split('\n').filter((line) => line !== '')).toHaveLength(2345);
        expect(table.calls.map((call) => call.range)).toEqual(['0-999', '1000-1999', '2000-2999']);
    });

    it('stops at an exact page end without a fourth request erroring out', async () => {
        const table = fakeTable(Array.from({ length: 2000 }, (_, index) => ({ name: 'receipts', line: String(index) })));
        const text = await store(table).read('receipts');
        expect(text.split('\n').filter((line) => line !== '')).toHaveLength(2000);
        expect(table.calls).toHaveLength(3);
    });

    it('appends one row per line, under the log name, and sends the key', async () => {
        const table = fakeTable();
        await store(table).append('receipts', '{"n":1}');
        expect(table.rows).toEqual([{ name: 'receipts', line: '{"n":1}' }]);
        expect(table.calls[0]?.method).toBe('POST');
    });

    it('throws when the table cannot be written, so nothing passes the gate unrecorded', async () => {
        const table = fakeTable([], { failAppend: true });
        await expect(store(table).append('receipts', '{"n":1}')).rejects.toThrow('appending to the receipts log failed: 503');
    });
});

describe('a wallet export setting', () => {
    it('is read as a file when it names one, and taken as it is when it is the export itself', async () => {
        const { walletExport } = await import('../src/settings');
        const folder = await mkdtemp(join(tmpdir(), 'gate-export-'));
        const file = join(folder, 'account.export');
        const { writeFile } = await import('node:fs/promises');
        await writeFile(file, '{"environment":"testnet"}');
        expect(await walletExport(file)).toBe('{"environment":"testnet"}');
        expect(await walletExport('  {"environment":"testnet","value":{}}')).toBe('  {"environment":"testnet","value":{}}');
        await expect(walletExport(join(folder, 'missing.export'))).rejects.toThrow('ENOENT');
    });
});
