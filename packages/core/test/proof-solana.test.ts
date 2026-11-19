import { ed25519 } from '@noble/curves/ed25519.js';
import { describe, expect, it } from 'vitest';

import { MemoryNonceStore, NonceStoreError, type NonceStore } from '../src/proof/nonce';
import { contentDigest, ProofError, signSolanaRequest, verifySolanaRequest, type SolanaSigner } from '../src/proof/solana';

// Test vectors. The key is the 32 bytes 01 to 20; the nonce is the 16 bytes 00 to 0f. The expected values below
// were computed outside this package, with the signature base written out by hand as RFC 9421 section 2.5
// describes, so they check the base as well as the signature.
const SECRET = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const PUBLIC_KEY = ed25519.getPublicKey(SECRET);
const PUBLIC_KEY_HEX = '79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad049664';
const ADDRESS = '9C6hybhQ6Aycep9jaUnP6uL9ZYvDjUp1aSkFWPUFJtpj';
const CHAIN = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const NONCE = 'AAECAwQFBgcICQoLDA0ODw';
const CREATED = 1792544874;
const NOW = (): number => CREATED * 1000;

const GET_INPUT = `sol=("@method" "@authority" "@path" "@query");created=${CREATED};expires=${CREATED + 60};nonce="${NONCE}";keyid="${CHAIN}:${ADDRESS}";alg="ed25519"`;
const GET_SIGNATURE = 'sol=:xVWeSSW6KTS0zj048eBDX5l7TPgIuGsO32mYcU6jWJzk4ol8WCAmyL0PeBarb2HyX4VfiDH1lqy/KKWU0CCAAQ==:';
const POST_BODY = JSON.stringify({ ask: 'notes' });
const POST_DIGEST = 'sha-256=:YQE732ivlhu8t7SjjtCPkegWAp8CVT9JT36co0Ws9wk=:';
const POST_INPUT = `sol=("@method" "@authority" "@path" "@query" "content-digest");created=${CREATED};expires=${CREATED + 60};nonce="${NONCE}";keyid="${CHAIN}:${ADDRESS}";alg="ed25519"`;
const POST_SIGNATURE = 'sol=:unj3kvAkHw4FyCIJNO/Ce1a9PlKV5Xg9esezcHteCUXnuoFP9xRN8CGWNs0cdGoW009UgFpsfl42aC7B3nr9DA==:';

const signer: SolanaSigner = { chain: CHAIN, publicKey: PUBLIC_KEY, sign: (message) => ed25519.sign(message, SECRET) };

const getRequest = (): Request => new Request('https://api.example.com/v1/report?week=47');
const postRequest = (): Request =>
    new Request('https://API.example.com/v1/ask', { method: 'POST', body: POST_BODY, headers: { 'Content-Type': 'application/json' } });

const signedGet = (): Promise<Request> => signSolanaRequest(getRequest(), signer, { now: NOW, nonce: NONCE });
const signedPost = (): Promise<Request> => signSolanaRequest(postRequest(), signer, { now: NOW, nonce: NONCE });
const verify = (request: Request, nonceStore: NonceStore = new MemoryNonceStore(), now = NOW) =>
    verifySolanaRequest(request, { nonceStore, now });

/** The same signed headers on a different request: what an attacker who captured them could try. */
function replant(signed: Request, url: string, init: RequestInit = {}): Request {
    return new Request(url, { method: signed.method, headers: signed.headers, ...init });
}

describe('signSolanaRequest', () => {
    it('produces the test vector for a request without a body', async () => {
        const signed = await signedGet();
        expect(signed.headers.get('signature-input')).toBe(GET_INPUT);
        expect(signed.headers.get('signature')).toBe(GET_SIGNATURE);
        expect(signed.headers.get('content-digest')).toBeNull();
    });

    it('produces the test vector for a request with a body, and signs its digest', async () => {
        const signed = await signedPost();
        expect(contentDigest(new TextEncoder().encode(POST_BODY))).toBe(POST_DIGEST);
        expect(signed.headers.get('content-digest')).toBe(POST_DIGEST);
        expect(signed.headers.get('signature-input')).toBe(POST_INPUT);
        expect(signed.headers.get('signature')).toBe(POST_SIGNATURE);
        expect(await signed.text()).toBe(POST_BODY);
    });

    it('uses a fresh nonce each time when none is given', async () => {
        const first = await signSolanaRequest(getRequest(), signer);
        const second = await signSolanaRequest(getRequest(), signer);
        expect(first.headers.get('signature-input')).not.toBe(second.headers.get('signature-input'));
    });

    it('keeps a signature that another scheme already put on the request', async () => {
        const request = new Request('https://api.example.com/', {
            headers: { 'Signature-Input': 'eth=("@method");created=1;keyid="erc8128:1:0xabc"', Signature: 'eth=:AAAA:' },
        });
        const signed = await signSolanaRequest(request, signer, { now: NOW, nonce: NONCE });
        expect(signed.headers.get('signature-input')).toMatch(/^eth=.*, sol=/);
        expect((await verify(signed)).ok).toBe(true);
    });

    it.each([
        ['a chain that is not Solana', { ...signer, chain: 'eip155:1' as const }, {}],
        ['a key of the wrong length', { ...signer, publicKey: PUBLIC_KEY.subarray(1) }, {}],
        ['a validity longer than five minutes', signer, { validitySeconds: 301 }],
        ['a nonce that is too short', signer, { nonce: 'short' }],
    ])('refuses %s', async (_name, badSigner, options) => {
        await expect(signSolanaRequest(getRequest(), badSigner, options)).rejects.toBeInstanceOf(ProofError);
    });

    it('refuses to sign a request twice', async () => {
        await expect(signSolanaRequest(await signedGet(), signer)).rejects.toBeInstanceOf(ProofError);
    });
});

describe('verifySolanaRequest', () => {
    it('accepts the signed request and names the key', async () => {
        expect(await verify(await signedGet())).toEqual({
            ok: true,
            chain: CHAIN,
            address: ADDRESS,
            publicKeyHex: PUBLIC_KEY_HEX,
            created: CREATED,
            expires: CREATED + 60,
        });
        expect((await verify(await signedPost())).ok).toBe(true);
    });

    it('treats the host name without regard to case', async () => {
        const signed = await signedPost();
        expect((await verify(replant(signed, 'https://api.example.com/v1/ask', { body: POST_BODY }))).ok).toBe(true);
    });

    it.each([
        ['another method', 'https://api.example.com/v1/report?week=47', { method: 'DELETE' }],
        ['another host', 'https://evil.example.com/v1/report?week=47', {}],
        ['another path', 'https://api.example.com/v1/admin?week=47', {}],
        ['another query', 'https://api.example.com/v1/report?week=48', {}],
        ['no query', 'https://api.example.com/v1/report', {}],
    ])('rejects the signature on %s', async (_name, url, init) => {
        expect(await verify(replant(await signedGet(), url, init))).toEqual({ ok: false, reason: 'bad_signature' });
    });

    it('rejects a changed body', async () => {
        const tampered = replant(await signedPost(), 'https://api.example.com/v1/ask', { body: JSON.stringify({ ask: 'everything' }) });
        expect(await verify(tampered)).toEqual({ ok: false, reason: 'bad_content_digest' });
    });

    it('rejects a body added to a request that was signed without one', async () => {
        const signed = await signedGet();
        const withBody = new Request('https://api.example.com/v1/report?week=47', { method: 'POST', headers: signed.headers, body: 'x' });
        expect(await verify(withBody)).toEqual({ ok: false, reason: 'content_digest_required' });
    });

    it('rejects a nonce that was already used', async () => {
        const store = new MemoryNonceStore({ now: NOW });
        expect((await verify(await signedGet(), store)).ok).toBe(true);
        expect(await verify(await signedGet(), store)).toEqual({ ok: false, reason: 'nonce_reused' });
    });

    it('does not spend the nonce of a request whose signature is wrong', async () => {
        const store = new MemoryNonceStore({ now: NOW });
        await verify(replant(await signedGet(), 'https://api.example.com/v1/admin?week=47'), store);
        expect((await verify(await signedGet(), store)).ok).toBe(true);
    });

    it.each([
        ['expired', (CREATED + 60) * 1000, 'request_expired'],
        ['from too far in the future', (CREATED - 31) * 1000, 'request_not_yet_valid'],
    ])('rejects a request that is %s', async (_name, at, reason) => {
        expect(await verify(await signedGet(), new MemoryNonceStore(), () => at)).toEqual({ ok: false, reason });
    });

    it('allows the two clocks to differ by thirty seconds', async () => {
        expect((await verify(await signedGet(), new MemoryNonceStore(), () => (CREATED - 30) * 1000)).ok).toBe(true);
    });

    it.each([
        ['a validity longer than five minutes', GET_INPUT.replace(`expires=${CREATED + 60}`, `expires=${CREATED + 301}`), 'request_validity_too_long'],
        ['an expiry before the signing time', GET_INPUT.replace(`expires=${CREATED + 60}`, `expires=${CREATED - 1}`), 'invalid_time'],
        ['another algorithm', GET_INPUT.replace('alg="ed25519"', 'alg="hmac-sha256"'), 'unsupported_algorithm'],
        ['a key id that is not a Solana key', GET_INPUT.replace(`keyid="${CHAIN}`, 'keyid="eip155:1'), 'invalid_keyid'],
        ['a short nonce', GET_INPUT.replace(NONCE, 'abc'), 'invalid_nonce'],
        ['an uncovered path', GET_INPUT.replace(' "@path"', ''), 'insufficient_coverage'],
        ['an unknown component', GET_INPUT.replace('"@query"', '"@query" "cookie"'), 'signature_input_invalid'],
        ['an extra parameter', `${GET_INPUT};tag="x"`, 'signature_input_invalid'],
        ['a repeated parameter', `${GET_INPUT};alg="ed25519"`, 'signature_input_invalid'],
        ['no parameters at all', 'sol=("@method")', 'signature_input_invalid'],
    ])('rejects %s', async (_name, input, reason) => {
        const request = new Request('https://api.example.com/v1/report?week=47', {
            headers: { 'Signature-Input': input, Signature: GET_SIGNATURE },
        });
        expect((await verify(request)).ok).toBe(false);
        expect(await verify(request)).toMatchObject({ ok: false, reason });
    });

    it.each([
        ['no signature headers', {}],
        ['a signature under another label', { 'Signature-Input': GET_INPUT.replace('sol=', 'sig1='), Signature: GET_SIGNATURE.replace('sol=', 'sig1=') }],
    ])('reports %s as missing', async (_name, headers) => {
        expect(await verify(new Request('https://api.example.com/v1/report?week=47', { headers }))).toEqual({
            ok: false,
            reason: 'signature_missing',
        });
    });

    it('rejects a signature that is not 64 bytes', async () => {
        const request = new Request('https://api.example.com/v1/report?week=47', {
            headers: { 'Signature-Input': GET_INPUT, Signature: 'sol=:AAAA:' },
        });
        expect(await verify(request)).toMatchObject({ ok: false, reason: 'signature_input_invalid' });
    });

    it('refuses the request when the nonce cannot be recorded', async () => {
        const broken: NonceStore = { consume: () => Promise.reject(new NonceStoreError('store offline')) };
        expect(await verify(await signedGet(), broken)).toEqual({ ok: false, reason: 'nonce_store_unavailable', detail: 'store offline' });
    });
});
