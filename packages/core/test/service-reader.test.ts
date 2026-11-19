import { describe, expect, it } from 'vitest';

import { RegistryError, ServiceReader } from '../src/registry/service-reader';
import { AGENT, AGENT_JSON, AGENT_KEY, BADGE, BINDING, BINDING_JSON, OWNER } from './fixtures';

interface Call {
    url: string;
    body: unknown;
}

function toolReply(value: unknown, isError = false): string {
    const text = typeof value === 'string' && isError ? value : JSON.stringify(value);
    return JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }], isError } });
}

/** A reader whose network is a queue of canned responses, recording what was asked. */
function harness(responses: Array<Response | Error>) {
    const calls: Call[] = [];
    const sleeps: number[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
        calls.push({ url: String(input), body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
        const next = responses.shift();
        if (next === undefined) throw new Error('no canned response left');
        if (next instanceof Error) throw next;
        return next;
    };
    const reader = new ServiceReader({
        fetch: fetchImpl,
        sleep: async (ms) => {
            sleeps.push(ms);
        },
    });
    return { reader, calls, sleeps };
}

const json = (body: string, status = 200, headers: Record<string, string> = {}) => new Response(body, { status, headers });

describe('ServiceReader lookups', () => {
    it('maps an agent record and sends the token id as a string', async () => {
        const { reader, calls } = harness([json(toolReply(AGENT_JSON))]);
        expect(await reader.agentOf(993n)).toEqual({ ...AGENT, registeredAt: '2026-11-02T21:23:10.765+00:00' });
        expect(calls[0]?.url).toBe('https://agent-registry-mcp.concordium.com/mcp');
        expect(calls[0]?.body).toMatchObject({
            method: 'tools/call',
            params: { name: 'agent_of', arguments: { token_id: '993', network: 'testnet' } },
        });
    });

    it('reads a reply wrapped as a server-sent event', async () => {
        const { reader } = harness([json(`event: message\ndata: ${toolReply(AGENT_JSON)}\n\n`)]);
        expect((await reader.agentByBadge(BADGE))?.tokenId).toBe(993n);
    });

    it('returns null when the registry has no such agent', async () => {
        const { reader } = harness([json(toolReply(null))]);
        expect(await reader.agentOf(5n)).toBeNull();
    });

    it('maps a key binding and names the key registry contract when looking an agent up by key', async () => {
        const { reader, calls } = harness([json(toolReply(BINDING_JSON)), json(toolReply(AGENT_JSON))]);
        expect(await reader.ownerOfKey(AGENT_KEY)).toEqual(BINDING);
        expect((await reader.agentByExternalKey(AGENT_KEY))?.ownerAccount).toBe(OWNER);
        expect(calls[1]?.body).toMatchObject({
            params: { arguments: { external_reference: { contract_address: { index: 12801, subindex: 0 }, kind: 'Cis8' } } },
        });
    });

    it('reuses a found record instead of asking twice', async () => {
        const { reader, calls } = harness([json(toolReply(AGENT_JSON))]);
        await reader.agentOf(993n);
        await reader.agentOf(993n);
        expect(calls).toHaveLength(1);
    });

    it('asks again once the cached record has expired', async () => {
        let clock = 0;
        const responses = [json(toolReply(AGENT_JSON)), json(toolReply({ ...AGENT_JSON, status: 'Revoked' }))];
        const reader = new ServiceReader({ fetch: async () => responses.shift() ?? json('{}', 500), now: () => clock, positiveTtlMs: 1_000 });
        expect((await reader.agentOf(993n))?.status).toBe('Active');
        clock = 1_001;
        expect((await reader.agentOf(993n))?.status).toBe('Revoked');
    });
});

describe('ServiceReader failures', () => {
    it('raises REGISTRY_REJECTED when the tool reports an error, such as a bad checksum', async () => {
        const { reader } = harness([json(toolReply('decoding chain response failed: invalid checksum', true))]);
        await expect(reader.agentByBadge('JyP9Y8gHmf4U8QPMm1TkX')).rejects.toMatchObject({ code: 'REGISTRY_REJECTED' });
    });

    it('waits and retries when rate limited, then succeeds', async () => {
        const { reader, calls, sleeps } = harness([json('', 429, { 'retry-after': '1' }), json(toolReply(AGENT_JSON))]);
        expect((await reader.agentOf(993n))?.badge).toBe(BADGE);
        expect(calls).toHaveLength(2);
        expect(sleeps).toEqual([1_000]);
    });

    it('never waits longer than two seconds, whatever the registry asks for', async () => {
        const { reader, sleeps } = harness([json('', 429, { 'retry-after': '120' }), json(toolReply(null))]);
        await reader.agentOf(1n);
        expect(sleeps).toEqual([2_000]);
    });

    it('gives up with REGISTRY_UNAVAILABLE after the retries are used', async () => {
        const { reader, calls } = harness([json('', 503), json('', 503), json('', 503)]);
        await expect(reader.agentOf(993n)).rejects.toMatchObject({ code: 'REGISTRY_UNAVAILABLE' });
        expect(calls).toHaveLength(3);
    });

    it('retries a network failure and keeps the cause', async () => {
        const { reader } = harness([new TypeError('fetch failed'), new TypeError('fetch failed'), new TypeError('fetch failed')]);
        const error = await reader.agentOf(993n).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(RegistryError);
        expect((error as RegistryError).code).toBe('REGISTRY_UNAVAILABLE');
        expect((error as RegistryError).cause).toBeInstanceOf(TypeError);
    });

    it('raises REGISTRY_BAD_RESPONSE for a record that lacks required fields', async () => {
        const { reader } = harness([json(toolReply({ token_id: '1', status: 'Active' }))]);
        await expect(reader.agentOf(1n)).rejects.toMatchObject({ code: 'REGISTRY_BAD_RESPONSE' });
    });

    it('raises REGISTRY_BAD_RESPONSE for a body that is not JSON', async () => {
        const { reader } = harness([json('<html>gateway</html>')]);
        await expect(reader.agentOf(1n)).rejects.toMatchObject({ code: 'REGISTRY_BAD_RESPONSE' });
    });
});

describe('ServiceReader card check', () => {
    it('reports a matching card', async () => {
        const body = JSON.stringify({ badge_valid: true, issues: [], checks: { card_fetched: true, hash_matches_on_chain: true } });
        const { reader, calls } = harness([json(body)]);
        expect(await reader.cardCheck(BADGE)).toEqual({ fetched: true, hashMatches: true, issues: [] });
        expect(calls[0]?.url).toBe(`https://agent-registry-mcp.concordium.com/v1/check-badge/${BADGE}?network=testnet`);
    });

    it('reports a mismatch and passes the issues on', async () => {
        const body = JSON.stringify({ issues: ['card hash differs'], checks: { card_fetched: true, hash_matches_on_chain: false } });
        const { reader } = harness([json(body)]);
        expect(await reader.cardCheck(BADGE)).toEqual({ fetched: true, hashMatches: false, issues: ['card hash differs'] });
    });

    it('has no comparison to give when the card could not be fetched', async () => {
        const body = JSON.stringify({ issues: [], checks: { card_fetched: false, hash_matches_on_chain: false } });
        const { reader } = harness([json(body)]);
        expect((await reader.cardCheck(BADGE)).hashMatches).toBeNull();
    });

    it('turns a refusal such as 404 into "nothing to compare" instead of an error', async () => {
        const { reader } = harness([json(JSON.stringify({ error: 'not_found', message: 'no agent at that token address' }), 404)]);
        expect(await reader.cardCheck(BADGE)).toEqual({ fetched: false, hashMatches: null, issues: ['no agent at that token address'] });
    });
});

describe.runIf(process.env['LIVE'] === '1')('ServiceReader against live testnet', () => {
    const reader = new ServiceReader();

    it('resolves agent 993 and its key binding', async () => {
        const agent = await reader.agentOf(993n);
        expect(agent?.badge).toBe(BADGE);
        expect(agent?.externalKey).toBeDefined();
        if (agent?.externalKey === undefined) return;
        const binding = await reader.ownerOfKey(agent.externalKey);
        expect(binding?.owner).toBe(agent.ownerAccount);
    }, 30_000);

    it('finds no binding for the same key under another namespace', async () => {
        expect(await reader.ownerOfKey({ ...AGENT_KEY, namespace: 'eip155:1' })).toBeNull();
    }, 30_000);

    it('lists recent registrations', async () => {
        const recent = await reader.recentRegistrations(3);
        expect(recent.length).toBeGreaterThan(0);
    }, 30_000);
});
