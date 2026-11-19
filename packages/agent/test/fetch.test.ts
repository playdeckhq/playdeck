import { BADGE_HEADER } from '@linkgate/core';
import { BASE_SEPOLIA, ETH_ACCOUNT, ETH_BADGE, FakeRegistry, OTHER_ETH_ACCOUNT, SOLANA_BADGE, SOLANA_CHAIN } from '@linkgate/gate/testing';
import { guard } from '@linkgate/gate/web';
import { describe, expect, it } from 'vitest';

import { createAgentFetch, evmSigner, solanaSigner } from '../src';

const URL_A = 'https://persona.example/api/persona/one/a2a/v1';
const BODY = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tasks/get', params: { id: 'none' } });
// The seed the gate's own fixtures use for their Solana agent.
const SOLANA_SEED = Uint8Array.from({ length: 32 }, (_, index) => index + 1);

/** A server with the real gate in front of it. It records every request that arrives, proven or not. */
function gatedServer() {
    const arrived: Request[] = [];
    const options = { network: 'testnet' as const, reader: new FakeRegistry() };
    const send: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        arrived.push(request.clone());
        const outcome = await guard(request, options);
        if (outcome instanceof Response) return outcome;
        return Response.json({ caller: outcome.agent?.badge ?? null, body: await request.text() });
    };
    return { arrived, send };
}

/** A server with no gate: it answers everyone, and records what it was shown. */
function openServer(status = 200) {
    const arrived: Request[] = [];
    const send: typeof fetch = async (input, init) => {
        arrived.push(new Request(input, init));
        return new Response('hello', { status });
    };
    return { arrived, send };
}

describe('a fetch that proves who is calling', () => {
    it('proves itself to a gate that asks, and the body arrives whole', async () => {
        const server = gatedServer();
        const agentFetch = createAgentFetch({ signer: evmSigner(ETH_ACCOUNT, BASE_SEPOLIA), badge: ETH_BADGE, fetch: server.send });

        const response = await agentFetch(URL_A, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: BODY });

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ caller: ETH_BADGE, body: BODY });
        // Asked plainly first, then with proof: two requests, and only the second names the badge.
        expect(server.arrived.map((request) => request.headers.get(BADGE_HEADER))).toEqual([null, ETH_BADGE]);
    });

    it('proves straight away to a server that has asked before', async () => {
        const server = gatedServer();
        const agentFetch = createAgentFetch({ signer: evmSigner(ETH_ACCOUNT, BASE_SEPOLIA), badge: ETH_BADGE, fetch: server.send });
        await agentFetch(URL_A, { method: 'POST', body: BODY });
        server.arrived.length = 0;

        const response = await agentFetch('https://persona.example/api/persona/two/a2a/v1', { method: 'POST', body: BODY });

        expect(response.status).toBe(200);
        expect(server.arrived).toHaveLength(1);
        // Each request carries a signature of its own: a second use of the first one would be refused as a replay.
        expect(server.arrived[0]?.headers.get('Signature-Input')).not.toBeNull();
    });

    it('never shows its badge or a signature to a server that did not ask', async () => {
        const server = openServer();
        const agentFetch = createAgentFetch({ signer: evmSigner(ETH_ACCOUNT, BASE_SEPOLIA), badge: ETH_BADGE, fetch: server.send });

        await agentFetch('https://elsewhere.example/page');
        await agentFetch('https://elsewhere.example/other', { method: 'POST', body: 'x' });

        expect(server.arrived).toHaveLength(2);
        for (const request of server.arrived) {
            expect(request.headers.get(BADGE_HEADER)).toBeNull();
            expect(request.headers.get('Signature')).toBeNull();
        }
    });

    it('takes a plain 401 as the answer: only a gate asking for proof is answered with one', async () => {
        const server = openServer(401);
        const agentFetch = createAgentFetch({ signer: evmSigner(ETH_ACCOUNT, BASE_SEPOLIA), badge: ETH_BADGE, fetch: server.send });
        expect((await agentFetch('https://elsewhere.example/private')).status).toBe(401);
        expect(server.arrived).toHaveLength(1);
    });

    it('proves on every request when told to', async () => {
        const server = gatedServer();
        const agentFetch = createAgentFetch({ signer: evmSigner(ETH_ACCOUNT, BASE_SEPOLIA), badge: ETH_BADGE, prove: 'always', fetch: server.send });
        expect((await agentFetch(URL_A, { method: 'POST', body: BODY })).status).toBe(200);
        expect(server.arrived).toHaveLength(1);
    });

    it('tries once with proof, and hands back the refusal when the gate still says no', async () => {
        const server = gatedServer();
        // A key that is not the key of the agent the badge names.
        const agentFetch = createAgentFetch({ signer: evmSigner(OTHER_ETH_ACCOUNT, BASE_SEPOLIA), badge: ETH_BADGE, fetch: server.send });

        const response = await agentFetch(URL_A, { method: 'POST', body: BODY });

        expect(response.status).toBe(403);
        expect(((await response.json()) as { error: string }).error).toBe('key_mismatch');
        expect(server.arrived).toHaveLength(2);
    });

    it('works with a Solana key as well', async () => {
        const server = gatedServer();
        const agentFetch = createAgentFetch({ signer: solanaSigner(SOLANA_SEED, SOLANA_CHAIN), badge: SOLANA_BADGE, fetch: server.send });
        const response = await agentFetch(URL_A, { method: 'POST', body: BODY });
        expect(response.status).toBe(200);
        expect(((await response.json()) as { caller: string }).caller).toBe(SOLANA_BADGE);
    });

    it('takes a Solana keypair in either of its two lengths, and nothing else', () => {
        const pair = new Uint8Array(64);
        pair.set(SOLANA_SEED);
        expect(solanaSigner(pair, SOLANA_CHAIN).address).toBe(solanaSigner(SOLANA_SEED, SOLANA_CHAIN).address);
        expect(() => solanaSigner(new Uint8Array(31), SOLANA_CHAIN)).toThrow('32 bytes');
        expect(() => evmSigner(ETH_ACCOUNT, 0)).toThrow('chain id');
    });
});
