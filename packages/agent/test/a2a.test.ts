import { BASE_SEPOLIA, ETH_ACCOUNT, ETH_BADGE, FakeRegistry, agent } from '@linkgate/gate/testing';
import { guard } from '@linkgate/gate/web';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';

import { callAgent, CallError, cardAddresses, createAdaptor, evmSigner, peerTokensFrom, RECEIPT_EXTENSION, type A2AVersion } from '../src';

// The disclosure extension a Playdeck puts on every answer: whose persona sent it.
const DISCLOSURE_EXTENSION = 'https://www.playdeck.co/a2a/extensions/disclosure/v1';

// The hosts here are made up: every name looks up to a public documentation address (TEST-NET-3), so no test asks a real resolver.
vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '203.0.113.10', family: 4 }] }));

const SITE = 'https://playdeck.example/alex';
const ENDPOINT = 'https://playdeck.example/alex/a2a';
const GOOD_TOKEN = 'pd_peer_good_token_1234';
const RECEIPT_HASH = 'a'.repeat(64);
const PREV_HASH = 'b'.repeat(64);

interface StubOptions {
    versions?: A2AVersion[];
    /** The Playdeck takes callers with no credentials. */
    publicLane?: boolean;
    /** Answer every message with a 402 asking for this many micro CCD. */
    priceMicroCcd?: bigint;
    /** Answer every message with this JSON-RPC error. */
    rpcError?: string;
    rpcErrorCode?: number;
}

/** A Playdeck behind the real gate, reached without a network: its card, its endpoint and the lanes it serves. */
function stubPlaydeck(options: StubOptions = {}) {
    const versions = options.versions ?? ['1.0', '0.3'];
    const reader = new FakeRegistry();
    const seen: Request[] = [];
    const card = {
        name: 'Alex  Rivera',
        description: 'Alex, in their own words.',
        ...(versions.includes('1.0') ? { supportedInterfaces: [{ url: ENDPOINT, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }] } : {}),
        ...(versions.includes('0.3') ? { url: ENDPOINT, protocolVersion: '0.3.0', preferredTransport: 'JSONRPC' } : {}),
    };
    const lanes = {
        peers: async (token: string) => (token === GOOD_TOKEN ? { id: 'peer-1', name: 'Research bot' } : null),
        ...(options.publicLane === false ? {} : { public: { limitPerCaller: { requests: 100, perSeconds: 60 }, callerOf: () => 'test-caller' } }),
    };

    const answer = (lane: string, method: string, id: unknown): Response => {
        const metadata = { [RECEIPT_EXTENSION]: { trustLevel: lane, receiptHash: RECEIPT_HASH, prevHash: PREV_HASH, verifyUrl: 'https://playdeck.example/r/1' } };
        if (method === 'SendMessage' && lane === 'verified') {
            // As the API's open lane answers a verified agent's plain message (services/api/agent/a2a_open.py): the
            // reply on the status, the receipt and disclosure extensions on both, the caller's own thread.
            const text = 'Alex is free on Friday (verified).';
            const both = { ...metadata, [DISCLOSURE_EXTENSION]: { sentBy: "Sent by Alex Rivera's persona" } };
            const reply = { messageId: 'reply-1', role: 'ROLE_AGENT', parts: [{ text }], contextId: 'ctx-1', taskId: 'task-1', metadata: both, extensions: [RECEIPT_EXTENSION, DISCLOSURE_EXTENSION] };
            const task = {
                id: 'task-1',
                contextId: 'ctx-1',
                status: { state: 'TASK_STATE_COMPLETED', message: reply, timestamp: '2026-11-23T10:00:00.000Z' },
                history: [],
                artifacts: [{ artifactId: 'a1', name: 'reply', parts: [{ text }] }],
                metadata: both,
            };
            return Response.json({ jsonrpc: '2.0', id, result: { task } });
        }
        if (method === 'SendMessage') {
            const task = {
                id: 'task-1',
                contextId: 'ctx-1',
                status: { state: 'TASK_STATE_COMPLETED' },
                artifacts: [{ artifactId: 'a1', parts: [{ text: `Alex is free on Friday (${lane}).` }] }],
                metadata,
            };
            return Response.json({ jsonrpc: '2.0', id, result: { task } });
        }
        const task = {
            kind: 'task',
            id: 'task-1',
            contextId: 'ctx-1',
            status: { state: 'completed' },
            artifacts: [{ artifactId: 'a1', parts: [{ kind: 'text', text: `Alex is free on Friday (${lane}).` }] }],
            metadata,
        };
        return Response.json({ jsonrpc: '2.0', id, result: task });
    };

    const send: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        seen.push(request.clone());
        const url = new URL(request.url);
        if (request.method === 'GET') {
            return url.pathname === '/alex/.well-known/agent-card.json' ? Response.json(card) : new Response('not found', { status: 404 });
        }
        if (url.toString() !== ENDPOINT) return new Response('not found', { status: 404 });
        const admitted = await guard(request, { network: 'testnet', reader, lanes });
        if (admitted instanceof Response) return admitted;
        const lane = 'lane' in admitted ? admitted.lane : 'verified';
        if (options.priceMicroCcd !== undefined) {
            const required = { x402Version: 2, accepts: [{ scheme: 'exact', network: 'ccd:testnet', amount: options.priceMicroCcd.toString(), asset: 'CCD', payTo: 'payee' }] };
            return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(required)).toString('base64') } });
        }
        const body = (await request.json()) as { id: unknown; method: string; params?: { message?: { metadata?: Record<string, unknown> } } };
        // The API takes a verified agent's message on the open lane only when it carries no x-playdeck-auth block;
        // a signed one needs a connection, which this stub has none of.
        if (lane === 'verified' && body.params?.message?.metadata?.['x-playdeck-auth'] !== undefined) {
            return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32004, message: 'contextId does not resolve to an existing connection.' } });
        }
        if (options.rpcError !== undefined) return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: options.rpcErrorCode ?? -32000, message: options.rpcError } });
        const spoken = request.headers.get('A2A-Version');
        const expected = spoken === '1.0' ? 'SendMessage' : 'message/send';
        if (body.method !== expected) return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } });
        return answer(lane, body.method, body.id);
    };
    const posts = (): Request[] => seen.filter((request) => request.method === 'POST');
    return { send, seen, posts, reader };
}

const signed = { signer: evmSigner(ETH_ACCOUNT, BASE_SEPOLIA), badge: ETH_BADGE };

async function refusal(promise: Promise<unknown>): Promise<CallError> {
    const outcome = await promise.then(
        () => null,
        (cause: unknown) => cause
    );
    if (!(outcome instanceof CallError)) throw new Error(`expected a CallError, got ${String(outcome)}`);
    return outcome;
}

describe('finding the card', () => {
    it('reads a given path first, then the well-known paths under it, then under the origin', () => {
        expect(cardAddresses('playdeck.example/alex/')).toEqual([
            'https://playdeck.example/alex/',
            'https://playdeck.example/alex/.well-known/agent-card.json',
            'https://playdeck.example/alex/.well-known/agent.json',
            'https://playdeck.example/.well-known/agent-card.json',
            'https://playdeck.example/.well-known/agent.json',
        ]);
        expect(cardAddresses('https://playdeck.example/card.json#top')).toEqual(['https://playdeck.example/card.json']);
    });

    it('refuses an address that is not https, or is outside the hosts it may call', async () => {
        expect(() => cardAddresses('http://playdeck.example/alex')).toThrow(CallError);
        expect(() => cardAddresses('https://playdeck.example/alex', ['other.example'])).toThrow('not set up to call');
        const playdeck = stubPlaydeck();
        expect((await refusal(callAgent('http://playdeck.example/alex', 'hi', { fetch: playdeck.send }))).code).toBe('not_allowed');
        expect(playdeck.seen).toHaveLength(0);
    });

    it('finds the card under the path it was given, and names it once, without spare spaces', async () => {
        const playdeck = stubPlaydeck();
        const reply = await callAgent(SITE, 'Is Alex free on Friday?', { fetch: playdeck.send });
        expect(reply.agent).toMatchObject({ name: 'Alex Rivera', endpoint: ENDPOINT, cardUrl: 'https://playdeck.example/alex/.well-known/agent-card.json' });
        expect(reply.agent.sha256).toMatch(/^[0-9a-f]{64}$/);
    });

    it('says so when there is no card', async () => {
        const playdeck = stubPlaydeck();
        const error = await refusal(callAgent('https://playdeck.example/nobody', 'hi', { fetch: playdeck.send }));
        expect(error.code).toBe('no_card');
    });

    it('refuses a card whose endpoint is not https', async () => {
        const send: typeof fetch = async () => Response.json({ name: 'Plain', url: 'http://plain.example/a2a', protocolVersion: '0.3.0' });
        expect((await refusal(callAgent('https://plain.example/', 'hi', { fetch: send }))).code).toBe('not_allowed');
    });
});

describe('a redirect while reading the card', () => {
    const CARD = { name: 'Moved', url: 'https://moved.example/a2a', protocolVersion: '0.3.0' };
    const moved = (location: string | null): Response => new Response(null, { status: 302, headers: location === null ? {} : { Location: location } });

    /** A fetch that answers from a table of addresses and records every address it was asked for. */
    function hops(table: Record<string, () => Response>): { send: typeof fetch; asked: string[] } {
        const asked: string[] = [];
        const send: typeof fetch = async (input, init) => {
            const url = String(input);
            asked.push(url);
            expect(init?.redirect).toBe('manual');
            const answer = table[url];
            return answer === undefined ? new Response(null, { status: 404 }) : answer();
        };
        return { send, asked };
    }

    it('follows a redirect to an allowed address', async () => {
        const web = hops({
            'https://old.example/card.json': () => moved('/v2/card.json'),
            'https://old.example/v2/card.json': () => moved('https://moved.example/card.json'),
            'https://moved.example/card.json': () => Response.json(CARD),
        });
        const reply = await refusal(callAgent('https://old.example/card.json', 'hi', { fetch: web.send }));
        // The card was read; the call then failed only because the table holds no endpoint.
        expect(reply.code).toBe('remote_error');
        expect(web.asked.slice(0, 3)).toEqual(['https://old.example/card.json', 'https://old.example/v2/card.json', 'https://moved.example/card.json']);
    });

    it('never requests a hop it may not reach', async () => {
        const web = hops({ 'https://old.example/card.json': () => moved('http://169.254.169.254/latest/meta-data/') });
        const error = await refusal(callAgent('https://old.example/card.json', 'hi', { fetch: web.send }));
        expect(error.code).toBe('not_allowed');
        expect(error.message).toContain('http://169.254.169.254/latest/meta-data/');
        expect(web.asked).toEqual(['https://old.example/card.json']);

        const inside = hops({ 'https://old.example/card.json': () => moved('https://10.0.0.5/card.json') });
        expect((await refusal(callAgent('https://old.example/card.json', 'hi', { fetch: inside.send }))).message).toContain('inside a private network');
        expect(inside.asked).toEqual(['https://old.example/card.json']);

        const elsewhere = hops({ 'https://old.example/card.json': () => moved('https://other.example/card.json') });
        expect((await refusal(callAgent('https://old.example/card.json', 'hi', { fetch: elsewhere.send, allowedHosts: ['old.example'] }))).code).toBe('not_allowed');
        expect(elsewhere.asked).toEqual(['https://old.example/card.json']);
    });

    const lookup = async (hostname: string) => [{ address: hostname === 'inside.example' ? '10.0.0.7' : '203.0.113.10' }];
    const PRIVATE = 'This address is inside a private network. Add its host to the allowed hosts to call it.';

    it('never reads a card at a name that points inside a private network, unless the host is listed', async () => {
        const web = hops({ 'https://inside.example/card.json': () => Response.json(CARD) });
        const error = await refusal(callAgent('https://inside.example/card.json', 'hi', { fetch: web.send, lookup }));
        expect(error.message).toBe(PRIVATE);
        expect(web.asked).toEqual([]);

        await refusal(callAgent('https://inside.example/card.json', 'hi', { fetch: web.send, lookup, allowedHosts: ['inside.example', 'moved.example'] }));
        expect(web.asked[0]).toBe('https://inside.example/card.json');
    });

    it('never follows a hop to a name that points inside a private network, unless the host is listed', async () => {
        const web = hops({ 'https://old.example/card.json': () => moved('https://inside.example/card.json'), 'https://inside.example/card.json': () => Response.json(CARD) });
        const error = await refusal(callAgent('https://old.example/card.json', 'hi', { fetch: web.send, lookup }));
        expect(error.code).toBe('not_allowed');
        expect(error.message).toBe(`https://old.example/card.json sends callers on to https://inside.example/card.json. ${PRIVATE}`);
        expect(web.asked).toEqual(['https://old.example/card.json']);

        const listed = hops({ 'https://old.example/card.json': () => moved('https://inside.example/card.json'), 'https://inside.example/card.json': () => Response.json(CARD) });
        await refusal(callAgent('https://old.example/card.json', 'hi', { fetch: listed.send, lookup, allowedHosts: ['old.example', 'inside.example', 'moved.example'] }));
        expect(listed.asked).toContain('https://inside.example/card.json');
    });

    it('never calls an endpoint whose name points inside a private network, unless the host is listed', async () => {
        const card = { ...CARD, url: 'https://inside.example/a2a' };
        const web = hops({ 'https://old.example/card.json': () => Response.json(card) });
        const error = await refusal(callAgent('https://old.example/card.json', 'hi', { fetch: web.send, lookup }));
        expect(error.code).toBe('not_allowed');
        expect(error.message).toBe(`The card names its endpoint at https://inside.example/a2a. ${PRIVATE}`);
        expect(web.asked).toEqual(['https://old.example/card.json']);

        const listed = hops({ 'https://old.example/card.json': () => Response.json(card) });
        await refusal(callAgent('https://old.example/card.json', 'hi', { fetch: listed.send, lookup, allowedHosts: ['old.example', 'inside.example'] }));
        expect(listed.asked).toEqual(['https://old.example/card.json', 'https://inside.example/a2a']);
    });

    it('refuses a fourth redirect', async () => {
        const web = hops({
            'https://old.example/card.json': () => moved('/1.json'),
            'https://old.example/1.json': () => moved('/2.json'),
            'https://old.example/2.json': () => moved('/3.json'),
            'https://old.example/3.json': () => moved('/4.json'),
            'https://old.example/4.json': () => Response.json(CARD),
        });
        const error = await refusal(callAgent('https://old.example/card.json', 'hi', { fetch: web.send }));
        expect(error.message).toBe('The card address redirects too many times.');
        expect(web.asked).not.toContain('https://old.example/4.json');
    });

    it('says so when a redirect names no address', async () => {
        const web = hops({ 'https://old.example/card.json': () => moved(null) });
        const error = await refusal(callAgent('https://old.example/card.json', 'hi', { fetch: web.send }));
        expect(error.code).toBe('no_card');
        expect(error.message).toBe('https://old.example/card.json redirects without saying where to.');
    });
});

describe('the protocol version', () => {
    it('speaks 1.0 where the card offers it', async () => {
        const playdeck = stubPlaydeck();
        const reply = await callAgent(SITE, 'hi', { fetch: playdeck.send });
        const [post] = playdeck.posts();
        expect(post?.headers.get('A2A-Version')).toBe('1.0');
        expect(((await post?.json()) as { method: string }).method).toBe('SendMessage');
        expect(reply).toMatchObject({ state: 'completed', text: 'Alex is free on Friday (public).', taskId: 'task-1', contextId: 'ctx-1' });
    });

    it('speaks 0.3, blocking, to a card that offers only that', async () => {
        const playdeck = stubPlaydeck({ versions: ['0.3'] });
        const reply = await callAgent(SITE, 'hi', { fetch: playdeck.send, contextId: 'ctx-0' });
        const [post] = playdeck.posts();
        const body = (await post?.json()) as { method: string; params: { configuration: { blocking: boolean }; message: { contextId: string; parts: { kind: string }[] } } };
        expect(post?.headers.get('A2A-Version')).toBe('0.3');
        expect(body.method).toBe('message/send');
        expect(body.params.configuration.blocking).toBe(true);
        expect(body.params.message.contextId).toBe('ctx-0');
        expect(body.params.message.parts[0]?.kind).toBe('text');
        expect(reply.agent.version).toBe('0.3');
        expect(reply.text).toBe('Alex is free on Friday (public).');
    });
});

describe('the three lanes', () => {
    it('public: sends nothing, and reports the lane and the receipt the Playdeck wrote', async () => {
        const playdeck = stubPlaydeck();
        const reply = await callAgent(SITE, 'hi', { fetch: playdeck.send });
        const [post] = playdeck.posts();
        expect(post?.headers.has('Authorization')).toBe(false);
        expect(post?.headers.has('Signature')).toBe(false);
        expect(post?.headers.get('A2A-Extensions')).toBe(RECEIPT_EXTENSION);
        expect(reply).toMatchObject({ sentOn: 'public', servedOn: 'public', receipt: { hash: RECEIPT_HASH, prevHash: PREV_HASH, verifyUrl: 'https://playdeck.example/r/1' } });
    });

    it('peer: sends the token the owner issued, to that host only', async () => {
        const playdeck = stubPlaydeck();
        const tokens = new Map([['playdeck.example', GOOD_TOKEN]]);
        const reply = await callAgent(SITE, 'hi', { fetch: playdeck.send, peerTokenFor: (endpoint) => tokens.get(endpoint.hostname) });
        expect(playdeck.posts()[0]?.headers.get('Authorization')).toBe(`Bearer ${GOOD_TOKEN}`);
        expect(reply).toMatchObject({ sentOn: 'peer', servedOn: 'peer' });

        const elsewhere = stubPlaydeck();
        const other = new Map([['other.example', GOOD_TOKEN]]);
        const plain = await callAgent(SITE, 'hi', { fetch: elsewhere.send, peerTokenFor: (endpoint) => other.get(endpoint.hostname) });
        expect(elsewhere.posts()[0]?.headers.has('Authorization')).toBe(false);
        expect(plain.sentOn).toBe('public');
    });

    it('verified: signs the request with the agent key and badge, and the gate checks it on the registry', async () => {
        const playdeck = stubPlaydeck();
        const reply = await callAgent(SITE, 'hi', { fetch: playdeck.send, ...signed });
        const [post] = playdeck.posts();
        expect(post?.headers.get('Agent-Badge')).toBe(ETH_BADGE);
        expect(post?.headers.has('Signature-Input')).toBe(true);
        expect(post?.headers.has('Authorization')).toBe(false);
        expect(reply).toMatchObject({ sentOn: 'verified', servedOn: 'verified', text: 'Alex is free on Friday (verified).', contextId: 'ctx-1', receipt: { hash: RECEIPT_HASH } });
        // A plain message with no thread named: what the API's open lane answers for a verified agent.
        const sent = (await post?.json()) as { params: { message: { contextId?: string; metadata?: unknown } } };
        expect(sent.params.message.contextId).toBeUndefined();
        expect(sent.params.message.metadata).toBeUndefined();
    });

    it('reports the lane as sent, and no receipt, when the answer carries none', async () => {
        const send: typeof fetch = async (input, init) => {
            const request = new Request(input, init);
            if (request.method === 'GET') return Response.json({ name: 'Other', url: ENDPOINT, protocolVersion: '0.3.0' });
            return Response.json({ jsonrpc: '2.0', id: 1, result: { kind: 'message', role: 'agent', parts: [{ kind: 'text', text: 'Hello.' }] } });
        };
        const reply = await callAgent('https://playdeck.example/other.json', 'hi', { fetch: send });
        expect(reply).toMatchObject({ sentOn: 'public', servedOn: null, receipt: null, text: 'Hello.', state: 'completed' });
    });
});

describe('refusals', () => {
    it('401 on the public lane: says how to get in', async () => {
        const playdeck = stubPlaydeck({ publicLane: false });
        const error = await refusal(callAgent(SITE, 'hi', { fetch: playdeck.send }));
        expect(error.code).toBe('proof_required');
        expect(error.message).toContain('linkgate link');
    });

    it('401 for a token the owner revoked or never issued', async () => {
        const playdeck = stubPlaydeck();
        const error = await refusal(callAgent(SITE, 'hi', { fetch: playdeck.send, peerTokenFor: () => 'pd_peer_revoked_token' }));
        expect(error.code).toBe('token_refused');
        expect(error.message).toContain('revoked');
    });

    it('403 for an agent its owner switched off on Concordium', async () => {
        const playdeck = stubPlaydeck();
        playdeck.reader.add(agent({ status: 'Revoked' }));
        const error = await refusal(callAgent(SITE, 'hi', { fetch: playdeck.send, ...signed }));
        expect(error.code).toBe('revoked');
        expect(error.message).toContain('revoked');
    });

    it('402: names the price and pays nothing', async () => {
        const playdeck = stubPlaydeck({ priceMicroCcd: 250_000n });
        const error = await refusal(callAgent(SITE, 'hi', { fetch: playdeck.send, ...signed }));
        expect(error.code).toBe('payment_required');
        expect(error.message).toBe('Alex Rivera asks for 0.25 CCD on ccd:testnet before it answers. Nothing was paid.');
        expect(error.price).toMatchObject({ amount: '250000', asset: 'CCD', payTo: 'payee' });
        // One request went out, and it carried no payment.
        expect(playdeck.posts()).toHaveLength(1);
        expect(playdeck.posts()[0]?.headers.has('PAYMENT-SIGNATURE')).toBe(false);
    });

    it('a JSON-RPC error is the other side refusing, in its own words', async () => {
        const playdeck = stubPlaydeck({ rpcError: 'Alex does not take requests from strangers.' });
        const error = await refusal(callAgent(SITE, 'hi', { fetch: playdeck.send }));
        expect(error.code).toBe('refused');
        expect(error.message).toBe('Alex Rivera said: Alex does not take requests from strangers.');
    });

    it('a JSON-RPC internal error is a failure on the other side, not a refusal', async () => {
        const playdeck = stubPlaydeck({ rpcError: 'The Playdeck could not take this message. Try again later.', rpcErrorCode: -32603 });
        const error = await refusal(callAgent(SITE, 'hi', { fetch: playdeck.send }));
        expect(error.code).toBe('remote_error');
        expect(error.message).toBe('Alex Rivera failed on its side and did not answer: The Playdeck could not take this message. Try again later.');
    });

    it('a key is never used without its badge', async () => {
        const playdeck = stubPlaydeck();
        await expect(callAgent(SITE, 'hi', { fetch: playdeck.send, signer: signed.signer })).rejects.toThrow('set both or neither');
    });
});

describe('call_agent over MCP', () => {
    async function client(options: { peerTokens?: Map<string, string>; signedAs?: typeof signed } = {}) {
        const playdeck = stubPlaydeck();
        const server = createAdaptor({ ...options.signedAs, reader: playdeck.reader, fetch: playdeck.send, ...(options.peerTokens === undefined ? {} : { peerTokens: options.peerTokens }) });
        const mcp = new Client({ name: 'test', version: '0' });
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
        await Promise.all([server.connect(serverSide), mcp.connect(clientSide)]);
        const call = async (name: string, args: Record<string, unknown>) => {
            const result = await mcp.callTool({ name, arguments: args });
            const [first] = result.content as { text: string }[];
            return { isError: result.isError === true, text: first?.text ?? '' };
        };
        return { call, playdeck };
    }

    it('works with no key at all, on the public lane', async () => {
        const { call } = await client();
        const said = await call('call_agent', { card_url: SITE, text: 'Is Alex free on Friday?' });
        expect(said.isError).toBe(false);
        expect(JSON.parse(said.text)).toMatchObject({ agent: 'Alex Rivera', lane: 'public', answer: 'Alex is free on Friday (public).', receipt: { hash: RECEIPT_HASH } });
        const whoami = await call('whoami', {});
        expect(JSON.parse(whoami.text)).toMatchObject({ level: 'no_key' });
        const fetched = await call('signed_fetch', { url: ENDPOINT });
        expect(fetched).toMatchObject({ isError: true });
    });

    it('sends a configured token to its own host, and signs when a key is set', async () => {
        const peer = await client({ peerTokens: new Map([['playdeck.example', GOOD_TOKEN]]) });
        expect(JSON.parse((await peer.call('call_agent', { card_url: SITE, text: 'hi' })).text)).toMatchObject({ lane: 'peer' });
        const verified = await client({ signedAs: signed });
        expect(JSON.parse((await verified.call('call_agent', { card_url: SITE, text: 'hi', context_id: 'ctx-1' })).text)).toMatchObject({ lane: 'verified', context_id: 'ctx-1' });
    });

    it('hands a refusal back as an error the model can read', async () => {
        const { call } = await client({ peerTokens: new Map([['playdeck.example', 'pd_peer_revoked_token']]) });
        const said = await call('call_agent', { card_url: SITE, text: 'hi' });
        expect(said.isError).toBe(true);
        expect(said.text).toMatch(/^token_refused: /);
    });
});

describe('LINKGATE_PEER_TOKENS', () => {
    it('reads host=token pairs, and never echoes a bad entry', () => {
        expect(peerTokensFrom('Playdeck.example=pd_peer_a, other.example:443=pd_peer_b')).toEqual(
            new Map([
                ['playdeck.example', 'pd_peer_a'],
                ['other.example', 'pd_peer_b'],
            ])
        );
        expect(peerTokensFrom(undefined).size).toBe(0);
        expect(() => peerTokensFrom('pd_peer_secret_without_host')).toThrow('host=token');
        expect(() => peerTokensFrom('pd_peer_secret_without_host')).not.toThrow('pd_peer_secret');
    });
});
