import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { signEthereumRequest, verifyEthereumRequest } from '../src/proof/ethereum';
import { MemoryNonceStore, NonceStoreError, type NonceStore } from '../src/proof/nonce';

// The first account of the standard development mnemonic ("test test … junk"). It is public and holds nothing.
const ACCOUNT = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const ADDRESS = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const BASE_SEPOLIA = 84532;
const CREATED = 1792544874;
const NOW = (): number => CREATED * 1000;
const BODY = JSON.stringify({ ask: 'notes' });

const getRequest = (): Request => new Request('https://api.example.com/v1/report?week=47');
const postRequest = (): Request =>
    new Request('https://api.example.com/v1/ask', { method: 'POST', body: BODY, headers: { 'Content-Type': 'application/json' } });

const sign = (request: Request): Promise<Request> => signEthereumRequest(request, ACCOUNT, BASE_SEPOLIA, { created: CREATED });
const verify = (request: Request, nonceStore: NonceStore = new MemoryNonceStore(), now = NOW) =>
    verifyEthereumRequest(request, { nonceStore, now });

function replant(signed: Request, url: string, init: RequestInit = {}): Request {
    return new Request(url, { method: signed.method, headers: signed.headers, ...init });
}

describe('ERC-8128 round trip', () => {
    it('accepts a signed request and names the account and its chain', async () => {
        const verdict = await verify(await sign(getRequest()));
        expect(verdict).toMatchObject({ ok: true, chain: 'eip155:84532', created: CREATED });
        expect(verdict.ok && verdict.address.toLowerCase()).toBe(ADDRESS.toLowerCase());
    });

    it('accepts a signed request with a body', async () => {
        expect((await verify(await sign(postRequest()))).ok).toBe(true);
    });

    it.each([
        ['another method', 'https://api.example.com/v1/report?week=47', { method: 'DELETE' }],
        ['another host', 'https://evil.example.com/v1/report?week=47', {}],
        ['another path', 'https://api.example.com/v1/admin?week=47', {}],
        ['another query', 'https://api.example.com/v1/report?week=48', {}],
    ])('rejects the signature on %s', async (_name, url, init) => {
        expect((await verify(replant(await sign(getRequest()), url, init))).ok).toBe(false);
    });

    it('rejects a changed body', async () => {
        const tampered = replant(await sign(postRequest()), 'https://api.example.com/v1/ask', { body: JSON.stringify({ ask: 'everything' }) });
        expect((await verify(tampered)).ok).toBe(false);
    });

    it('rejects a request sent a second time', async () => {
        const store = new MemoryNonceStore({ now: NOW });
        const signed = await sign(getRequest());
        expect((await verify(signed.clone(), store)).ok).toBe(true);
        expect(await verify(signed.clone(), store)).toMatchObject({ ok: false, reason: 'nonce_reused' });
    });

    it('rejects an expired request', async () => {
        const later = (): number => (CREATED + 3600) * 1000;
        expect(await verify(await sign(getRequest()), new MemoryNonceStore(), later)).toMatchObject({ ok: false, reason: 'request_expired' });
    });

    it('rejects a request with no signature', async () => {
        expect(await verify(getRequest())).toMatchObject({ ok: false, reason: 'signature_missing' });
    });

    it('rejects a signature that carries no nonce', async () => {
        const signed = await signEthereumRequest(getRequest(), ACCOUNT, BASE_SEPOLIA, { created: CREATED });
        const input = signed.headers.get('signature-input') ?? '';
        // Dropping the nonce changes the signed parameters, so this fails on coverage or on the signature. Either
        // way a replayable request must not pass.
        const stripped = new Request(signed.url, {
            headers: { 'Signature-Input': input.replace(/;nonce="[^"]*"/, ''), Signature: signed.headers.get('signature') ?? '' },
        });
        expect((await verify(stripped)).ok).toBe(false);
    });

    it('refuses the request when the nonce cannot be recorded, and says it is an outage', async () => {
        const broken: NonceStore = { consume: () => Promise.reject(new NonceStoreError('store offline')) };
        expect(await verify(await sign(getRequest()), broken)).toMatchObject({ ok: false, reason: 'signature_verification_unavailable' });
    });
});
