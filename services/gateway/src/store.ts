import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { optionalSetting, setting } from './settings';

/**
 * Where the gate's record lives. A log is a sequence of lines, read back whole and in order, and only ever added
 * to at the end. The receipts and their anchors are two logs.
 *
 * On a server with a disk the logs are files. A container on a managed platform keeps no disk between runs, so
 * there the lines go to a database table instead, and come back as the same text.
 */
export interface LogStore {
    /** The whole log, lines joined with newlines. Empty when the log does not exist yet. */
    read(name: string): Promise<string>;
    append(name: string, line: string): Promise<void>;
}

/** One file per log, the name being its path. */
export class FileLogStore implements LogStore {
    async read(name: string): Promise<string> {
        try {
            return await readFile(name, 'utf8');
        } catch (cause) {
            if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
            return '';
        }
    }

    async append(name: string, line: string): Promise<void> {
        await mkdir(dirname(name), { recursive: true });
        await appendFile(name, `${line}\n`);
    }
}

// Supabase answers at most this many rows per request unless asked for a range, and asks for ranges in pages of
// the same size. The log is read page by page until a page comes back short.
const PAGE = 1000;

export interface TableLogStoreOptions {
    /** The Supabase project's URL, such as https://<ref>.supabase.co. */
    url: string;
    /** The service role key: the table is closed to every other role. */
    key: string;
    table?: string;
    fetch?: typeof fetch;
}

/** One table for every log, each row one line, told apart by name and kept in the order they were added. */
export class TableLogStore implements LogStore {
    private readonly endpoint: string;
    private readonly headers: Record<string, string>;
    private readonly fetch: typeof fetch;

    constructor(options: TableLogStoreOptions) {
        this.endpoint = `${options.url.replace(/\/$/, '')}/rest/v1/${options.table ?? 'gate_log'}`;
        this.headers = { apikey: options.key, Authorization: `Bearer ${options.key}`, 'Content-Type': 'application/json' };
        this.fetch = options.fetch ?? fetch;
    }

    async read(name: string): Promise<string> {
        const lines: string[] = [];
        for (let from = 0; ; from += PAGE) {
            const query = new URLSearchParams({ select: 'line', name: `eq.${name}`, order: 'position.asc' });
            const response = await this.fetch(`${this.endpoint}?${query}`, {
                headers: { ...this.headers, Range: `${from}-${from + PAGE - 1}` },
            });
            // 416 is Supabase's answer to a range past the end: nothing more to read.
            if (response.status === 416) break;
            if (!response.ok) throw new Error(`reading the ${name} log failed: ${response.status} ${await response.text()}`);
            const rows = (await response.json()) as { line: string }[];
            lines.push(...rows.map((row) => row.line));
            if (rows.length < PAGE) break;
        }
        return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
    }

    async append(name: string, line: string): Promise<void> {
        const response = await this.fetch(this.endpoint, {
            method: 'POST',
            headers: { ...this.headers, Prefer: 'return=minimal' },
            body: JSON.stringify({ name, line }),
        });
        if (!response.ok) throw new Error(`appending to the ${name} log failed: ${response.status} ${await response.text()}`);
    }
}

// The store in use. Files unless the gateway is started with a table, so that every tool and test that names a
// file keeps working as it did. Set once at start-up, before anything is read or written.
let current: LogStore = new FileLogStore();

export const logStore = (): LogStore => current;

export function useLogStore(store: LogStore): void {
    current = store;
}

/**
 * Picks the store the settings name and makes it the one in use: a table when GATEWAY_LOG_SUPABASE_URL is set
 * (with GATEWAY_LOG_SUPABASE_KEY), files otherwise. The gateway and its command-line tools all start with this,
 * so a record kept in a table is anchored and checked from the same place it is written.
 */
export function openLogStore(): LogStore {
    const url = optionalSetting('GATEWAY_LOG_SUPABASE_URL');
    if (url !== undefined) useLogStore(new TableLogStore({ url, key: setting('GATEWAY_LOG_SUPABASE_KEY') }));
    return current;
}
