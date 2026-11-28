import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { describe, expect, it } from 'vitest';

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts');
const TSX = join(import.meta.dirname, '..', 'node_modules', '.bin', 'tsx');

/** Starts `linkgate mcp` as a host would, connects a client that negotiates the given way, and lists the tools. */
async function toolsSeenBy(mode: 'legacy' | { pin: string }): Promise<{ era: string | undefined; tools: string[] }> {
    const client = new Client({ name: 'test', version: '0' }, mode === 'legacy' ? {} : { versionNegotiation: { mode } });
    // No key, no tokens: the server must start and serve with nothing set.
    await client.connect(new StdioClientTransport({ command: TSX, args: [CLI, 'mcp'], env: { PATH: process.env['PATH'] ?? '' }, stderr: 'ignore' }));
    try {
        const { tools } = await client.listTools();
        return { era: client.getNegotiatedProtocolVersion(), tools: tools.map((tool) => tool.name).sort() };
    } finally {
        await client.close();
    }
}

const TOOLS = ['call_agent', 'signed_fetch', 'verify_agent', 'whoami'];

describe('linkgate mcp over stdio', () => {
    it('serves a client that opens with the initialize handshake (revision 2025-11-25 and older)', async () => {
        expect(await toolsSeenBy('legacy')).toEqual({ era: '2025-11-25', tools: TOOLS });
    }, 30_000);

    it('serves a stateless client on revision 2026-07-28, with no handshake', async () => {
        expect(await toolsSeenBy({ pin: '2026-07-28' })).toEqual({ era: '2026-07-28', tools: TOOLS });
    }, 30_000);
});
