import { beforeEach, describe, expect, it } from 'vitest';

import type { GateOptions, GateReceipt } from '../src/types';
import { guard, proofRequirement, refusalResponse, verifyRequest } from '../src/web';
import {
    agent,
    CREATED,
    ETH_BADGE,
    ETH_KEY,
    ethCall,
    FakeRegistry,
    NOW,
    OTHER_ETH_ACCOUNT,
    OTHER_OWNER,
    OWNER,
    solanaCall,
    SOLANA_BADGE,
    SOLANA_KEY,
    TESTNET,
} from './fixtures';

let registry: FakeRegistry;
let options: GateOptions;

beforeEach(() => {
    registry = new FakeRegistry();
    options = { network: 'testnet', reader: registry, now: NOW };
});

/** Runs the gate and gives back the HTTP answer a caller would see, or `null` when the request passes. */
async function answer(request: Request, gateOptions: GateOptions = options): Promise<Response | null> {
    const verdict = await verifyRequest(request, gateOptions);
    return verdict.allowed ? null : refusalResponse(verdict, request, gateOptions);
}

async function errorOf(response: Response | null): Promise<unknown> {
    return response === null ? null : ((await response.clone().json()) as { error: string }).error;
}

describe('a verified caller', () => {
    it('passes with an Ethereum key and is named with its owner', async () => {
        expect(await verifyRequest(await ethCall(), options)).toMatchObject({
            allowed: true,
            level: 'verified',
            agent: { badge: ETH_BADGE, tokenId: 1258n, ownerAccount: OWNER, scheme: 'erc8128', chain: 'eip155:84532' },
        });
    });

    it('passes with a Solana key', async () => {
        expect(await verifyRequest(await solanaCall(), options)).toMatchObject({
            allowed: true,
            agent: { badge: SOLANA_BADGE, scheme: 'rfc9421-ed25519', ownerAccount: OWNER },
        });
    });

    it('passes with a signed body', async () => {
        const request = await ethCall({ url: 'https://api.example.com/v1/ask', body: JSON.stringify({ ask: 'notes' }) });
        expect((await verifyRequest(request, options)).allowed).toBe(true);
    });

    it('passes when the badge is given in its CAIP-19 form', async () => {
        const request = await ethCall({ badge: `${TESTNET}/cis-2:${ETH_BADGE}` });
        expect((await verifyRequest(request, options)).allowed).toBe(true);
    });
});

// One case per row of the HTTP table in the protocol: who is turned away, with which status and error.
describe('the answers a caller gets', () => {
    it('401 agent_proof_required when there is no proof, with what to bring', async () => {
        const request = new Request('https://api.example.com/v1/report');
        const response = await answer(request, { ...options, linkUrl: 'https://www.playdeck.co/link' });
        expect(response?.status).toBe(401);
        expect(response?.headers.get('www-authenticate')).toBe('AgentProof realm="https://api.example.com"');
        const body = (await response?.json()) as Record<string, unknown>;
        expect(body).toMatchObject({
            error: 'agent_proof_required',
            scheme: 'linkgate',
            version: 1,
            network: TESTNET,
            registries: [`${TESTNET}:12802.0`],
            accept: ['erc8128', 'rfc9421-ed25519'],
            require: { badge: true, owner: [] },
            link: 'https://www.playdeck.co/link',
        });
        const header = response?.headers.get('agent-proof-required') ?? '';
        const decoded = JSON.parse(atob(header.replaceAll('-', '+').replaceAll('_', '/'))) as unknown;
        expect(decoded).toEqual(proofRequirement({ ...options, linkUrl: 'https://www.playdeck.co/link' }));
    });

    it('401 bad_signature when the request was changed after signing', async () => {
        const signed = await ethCall();
        const moved = new Request('https://api.example.com/v1/admin?week=47', { headers: signed.headers });
        const response = await answer(moved);
        expect(response?.status).toBe(401);
        expect(await errorOf(response)).toBe('bad_signature');
        expect(response?.headers.get('www-authenticate')).toContain('AgentProof');
    });

    it('401 expired when the signature is too old', async () => {
        const response = await answer(await ethCall({ created: CREATED - 3600 }));
        expect(response?.status).toBe(401);
        expect(await errorOf(response)).toBe('expired');
    });

    it('401 replay when the same signed request arrives twice', async () => {
        const signed = await ethCall();
        expect(await answer(signed.clone())).toBeNull();
        const response = await answer(signed.clone());
        expect(response?.status).toBe(401);
        expect(await errorOf(response)).toBe('replay');
    });

    it('401 replay for a Solana signature too', async () => {
        const signed = await solanaCall();
        expect(await answer(signed.clone())).toBeNull();
        expect(await errorOf(await answer(signed.clone()))).toBe('replay');
    });

    it('401 badge_header_missing when a signed request names no badge', async () => {
        const response = await answer(await ethCall({ badge: null }));
        expect(response?.status).toBe(401);
        expect(await errorOf(response)).toBe('badge_header_missing');
    });

    it('401 unknown_badge when the registry has no such agent', async () => {
        const response = await answer(await ethCall({ badge: 'JyP9YZZZZZZZZZZZZZZZZ' }));
        expect(response?.status).toBe(401);
        expect(await errorOf(response)).toBe('unknown_badge');
    });

    it('401 unknown_badge, not an outage, when the badge cannot even be decoded', async () => {
        const mistyped = 'JyP9Y1111111111111111';
        registry.malformed.add(mistyped);
        const response = await answer(await ethCall({ badge: mistyped }));
        expect(response?.status).toBe(401);
        expect(await errorOf(response)).toBe('unknown_badge');
    });

    it('401 untrusted_registry when the badge names another chain', async () => {
        const response = await answer(await ethCall({ badge: `ccd:${'ab'.repeat(16)}/cis-2:${ETH_BADGE}` }));
        expect(response?.status).toBe(401);
        expect(await errorOf(response)).toBe('untrusted_registry');
    });

    it('403 revoked when the owner switched the agent off', async () => {
        registry.add(agent({ status: 'Revoked' }));
        const response = await answer(await ethCall());
        expect(response?.status).toBe(403);
        expect(await errorOf(response)).toBe('revoked');
        expect(response?.headers.get('www-authenticate')).toBeNull();
    });

    it('403 key_mismatch when a valid signature comes from a key that is not the badge\'s', async () => {
        const response = await answer(await ethCall({ account: OTHER_ETH_ACCOUNT }));
        expect(response?.status).toBe(403);
        expect(await errorOf(response)).toBe('key_mismatch');
    });

    it('403 key_mismatch when a Solana key presents the badge of an Ethereum agent', async () => {
        expect(await errorOf(await answer(await solanaCall({ badge: ETH_BADGE })))).toBe('key_mismatch');
    });

    it('403 revoked when the key binding was revoked after the agent was registered', async () => {
        registry.bindings.set(ETH_KEY.publicKeyHex, { owner: OWNER, key: ETH_KEY, proofScheme: 'test', status: 'Revoked' });
        const response = await answer(await ethCall());
        expect(response?.status).toBe(403);
        expect(await response?.json()).toEqual({ error: 'revoked', detail: 'binding_inactive' });
    });

    it('403 revoked when the key now belongs to another owner', async () => {
        registry.bindings.set(ETH_KEY.publicKeyHex, { owner: OTHER_OWNER, key: ETH_KEY, proofScheme: 'test', status: 'Active' });
        expect(await errorOf(await answer(await ethCall()))).toBe('revoked');
    });

    it('403 revoked when the key has no binding at all', async () => {
        registry.bindings.delete(ETH_KEY.publicKeyHex);
        expect(await errorOf(await answer(await ethCall()))).toBe('revoked');
    });

    it('403 owner_fact_missing when the gate asks for a fact nobody has attested', async () => {
        const response = await answer(await ethCall(), { ...options, require: { owner: ['adult'] } });
        expect(response?.status).toBe(403);
        expect(await errorOf(response)).toBe('owner_fact_missing');
    });

    it('403 owner_denied for an owner on the deny list, and for one missing from the allow list', async () => {
        const denied = await answer(await ethCall(), { ...options, denyOwners: [OWNER] });
        expect(denied?.status).toBe(403);
        expect(await errorOf(denied)).toBe('owner_denied');
        expect(await errorOf(await answer(await ethCall(), { ...options, allowOwners: [OTHER_OWNER] }))).toBe('owner_denied');
        expect(await answer(await ethCall(), { ...options, allowOwners: [OWNER] })).toBeNull();
    });

    it('403 card_hash_mismatch when the card must match and does not', async () => {
        registry.card = { fetched: true, hashMatches: false, issues: ['hash differs'] };
        expect(await answer(await ethCall())).toBeNull();
        const response = await answer(await ethCall(), { ...options, require: { cardHash: true } });
        expect(response?.status).toBe(403);
        expect(await errorOf(response)).toBe('card_hash_mismatch');
    });

    it('429 rate_limited with Retry-After once an owner has used its allowance', async () => {
        const limited: GateOptions = { ...options, limitPerOwner: { requests: 2, perSeconds: 60 } };
        expect(await answer(await ethCall({ url: 'https://api.example.com/a' }), limited)).toBeNull();
        expect(await answer(await ethCall({ url: 'https://api.example.com/b' }), limited)).toBeNull();
        const response = await answer(await ethCall({ url: 'https://api.example.com/c' }), limited);
        expect(response?.status).toBe(429);
        expect(await errorOf(response)).toBe('rate_limited');
        expect(Number(response?.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    });

    it('503 registry_unavailable with Retry-After when the registry is down', async () => {
        registry.down = true;
        const response = await answer(await ethCall());
        expect(response?.status).toBe(503);
        expect(await errorOf(response)).toBe('registry_unavailable');
        expect(response?.headers.get('retry-after')).toBe('15');
    });
});

describe('the per-owner limit', () => {
    it('counts two keys of one owner as one caller', async () => {
        const limited: GateOptions = { ...options, limitPerOwner: { requests: 2, perSeconds: 60 } };
        expect((await verifyRequest(await ethCall(), limited)).allowed).toBe(true);
        expect((await verifyRequest(await solanaCall(), limited)).allowed).toBe(true);
        expect(await verifyRequest(await ethCall({ url: 'https://api.example.com/again' }), limited)).toMatchObject({
            allowed: false,
            error: 'rate_limited',
        });
    });

    it('does not let one owner use up another owner\'s allowance', async () => {
        registry.add(agent({ tokenId: 1259n, badge: SOLANA_BADGE, ownerAccount: OTHER_OWNER, externalKey: SOLANA_KEY }));
        const limited: GateOptions = { ...options, limitPerOwner: { requests: 1, perSeconds: 60 } };
        expect((await verifyRequest(await ethCall(), limited)).allowed).toBe(true);
        expect((await verifyRequest(await solanaCall(), limited)).allowed).toBe(true);
    });

    it('refills with time', async () => {
        let now = CREATED * 1000;
        const limited: GateOptions = { ...options, now: () => now, limitPerOwner: { requests: 1, perSeconds: 10 } };
        expect((await verifyRequest(await ethCall({ url: 'https://api.example.com/a' }), limited)).allowed).toBe(true);
        expect((await verifyRequest(await ethCall({ url: 'https://api.example.com/b' }), limited)).allowed).toBe(false);
        now += 10_000;
        expect((await verifyRequest(await ethCall({ url: 'https://api.example.com/c', created: CREATED + 10 }), limited)).allowed).toBe(true);
    });
});

describe('when things break', () => {
    it('lets a request through unverified only if the operator chose to stay open', async () => {
        registry.down = true;
        expect(await verifyRequest(await ethCall(), { ...options, onRegistryError: 'allow-unverified' })).toEqual({
            allowed: true,
            level: 'unverified',
            reason: 'registry_unavailable',
        });
        expect(await guard(await ethCall({ url: 'https://api.example.com/x' }), { ...options, onRegistryError: 'allow-unverified' })).toEqual({ agent: null });
    });

    it('still demands a valid signature while the registry is down', async () => {
        registry.down = true;
        const unsigned = new Request('https://api.example.com/v1/report');
        expect(await verifyRequest(unsigned, { ...options, onRegistryError: 'allow-unverified' })).toMatchObject({
            allowed: false,
            error: 'agent_proof_required',
        });
    });

    it('writes a receipt for every decision', async () => {
        const written: GateReceipt[] = [];
        const recording: GateOptions = { ...options, receipts: { write: async (receipt) => void written.push(receipt) } };
        await verifyRequest(await ethCall(), recording);
        await verifyRequest(new Request('https://api.example.com/v1/report'), recording);
        expect(written).toEqual([
            { at: new Date(CREATED * 1000).toISOString(), method: 'GET', path: '/v1/report', allowed: true, error: null, badge: ETH_BADGE, ownerAccount: OWNER },
            { at: new Date(CREATED * 1000).toISOString(), method: 'GET', path: '/v1/report', allowed: false, error: 'agent_proof_required', badge: null, ownerAccount: null },
        ]);
    });

    it('refuses a request whose receipt could not be written', async () => {
        const failing: GateOptions = { ...options, receipts: { write: () => Promise.reject(new Error('disk full')) } };
        expect(await verifyRequest(await ethCall(), failing)).toMatchObject({ allowed: false, status: 503, error: 'verification_unavailable' });
    });
});

describe('the open lanes', () => {
    const PEER = { id: 'peer-1', name: "Sam's agent" };
    const lookups: string[] = [];
    const peers = async (token: string): Promise<typeof PEER | null> => {
        lookups.push(token);
        return token === 'pd_peer_good' ? PEER : null;
    };
    const open = (limit = { requests: 2, perSeconds: 60 }): GateOptions => ({
        ...options,
        lanes: { peers, public: { limitPerCaller: limit, callerOf: (request) => request.headers.get('x-caller') ?? 'unknown' } },
    });
    const withBearer = (token: string) => new Request('https://api.example.com/v1/ask', { headers: { Authorization: `Bearer ${token}` } });

    beforeEach(() => {
        lookups.length = 0;
    });

    it('are closed unless the operator opens them', async () => {
        expect(await errorOf(await answer(withBearer('pd_peer_good')))).toBe('agent_proof_required');
        expect(await errorOf(await answer(new Request('https://api.example.com/v1/ask')))).toBe('agent_proof_required');
        expect(lookups).toEqual([]);
    });

    it('let a peer in by the token its owner issued, and name it', async () => {
        expect(await verifyRequest(withBearer('pd_peer_good'), open())).toEqual({ allowed: true, level: 'peer', peer: PEER });
        expect(await guard(withBearer('pd_peer_good'), open())).toEqual({ agent: null, lane: 'peer', peer: PEER });
    });

    it('refuse a token nobody holds, in the bearer scheme', async () => {
        const response = await answer(withBearer('pd_peer_revoked'), open());
        expect(response?.status).toBe(401);
        expect(await errorOf(response)).toBe('bad_peer_token');
        expect(response?.headers.get('www-authenticate')).toContain('Bearer realm="https://api.example.com", error="invalid_token"');
    });

    it('say a bearer token would be heard, when turning away a caller with no proof', async () => {
        const limited: GateOptions = { ...options, lanes: { peers } };
        const response = await answer(new Request('https://api.example.com/v1/ask'), limited);
        expect(response?.headers.get('www-authenticate')).toBe('AgentProof realm="https://api.example.com", Bearer realm="https://api.example.com"');
    });

    it('refuse rather than guess when the peer list cannot be read', async () => {
        const broken: GateOptions = { ...options, lanes: { peers: () => Promise.reject(new Error('database down')) } };
        expect(await verifyRequest(withBearer('pd_peer_good'), broken)).toMatchObject({ allowed: false, status: 503, error: 'verification_unavailable' });
    });

    it('judge a signed request by its badge, whatever token it also carries', async () => {
        const signed = await ethCall();
        const both = new Request(signed, { headers: new Headers(signed.headers) });
        both.headers.set('Authorization', 'Bearer pd_peer_good');
        expect(await verifyRequest(both, open())).toMatchObject({ allowed: true, level: 'verified' });
        expect(lookups).toEqual([]);
    });

    it('do not take a failed signature for a public caller', async () => {
        const signed = await ethCall();
        const changed = new Request(signed.url, { method: 'POST', headers: signed.headers, body: 'changed' });
        expect(await verifyRequest(changed, open())).toMatchObject({ allowed: false, status: 401, error: 'bad_signature' });
    });

    it('let a caller with no credentials through as public, counted per caller', async () => {
        const from = (caller: string) => new Request('https://api.example.com/v1/ask', { headers: { 'x-caller': caller } });
        const gate = open({ requests: 1, perSeconds: 60 });
        expect(await verifyRequest(from('a'), gate)).toEqual({ allowed: true, level: 'public', caller: 'a' });
        expect(await verifyRequest(from('a'), gate)).toMatchObject({ allowed: false, status: 429, error: 'rate_limited' });
        expect(await verifyRequest(from('b'), gate)).toMatchObject({ allowed: true, level: 'public' });
    });

    it('name the lane in the receipt, and leave a badge caller\'s receipt as it always was', async () => {
        const written: GateReceipt[] = [];
        const recording: GateOptions = { ...open(), receipts: { write: async (receipt) => void written.push(receipt) } };
        await verifyRequest(withBearer('pd_peer_good'), recording);
        await verifyRequest(withBearer('pd_peer_revoked'), recording);
        await verifyRequest(new Request('https://api.example.com/v1/ask'), recording);
        await verifyRequest(await ethCall(), recording);
        expect(written.map((receipt) => [receipt.allowed, receipt.level, receipt.peer])).toEqual([
            [true, 'peer', 'peer-1'],
            [false, 'peer', null],
            [true, 'public', null],
            [true, undefined, undefined],
        ]);
        expect(Object.keys(written[3] ?? {})).not.toContain('level');
    });
});
