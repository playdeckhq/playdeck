import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { base58, base64, base64urlnopad } from '@scure/base';

import type { Caip2 } from '../types';
import type { NonceStore } from './nonce';

// A request signed with a Solana key follows RFC 9421 (HTTP Message Signatures) with the ed25519 algorithm.
// ERC-8128 covers Ethereum keys only, so this is the same idea in the smallest form that RFC 9421 allows:
//
//   Signature-Input: sol=("@method" "@authority" "@path" "@query" "content-digest");created=…;expires=…;nonce="…";keyid="solana:<chain>:<base58 key>";alg="ed25519"
//   Signature: sol=:<base64 of the 64 signature bytes>:
//   Content-Digest: sha-256=:<base64 of SHA-256(body)>:      only when the request has a body

const LABEL = 'sol';
const ALGORITHM = 'ed25519';
/** Every signature is tied to one request: its method, host, path and query are always signed. */
const REQUEST_COMPONENTS = ['@method', '@authority', '@path', '@query'] as const;
const DIGEST_COMPONENT = 'content-digest';
/** The longest a signature may stay valid, and how far two clocks may disagree. Same limits as ERC-8128. */
export const MAX_VALIDITY_SECONDS = 300;
export const CLOCK_SKEW_SECONDS = 30;
const DEFAULT_VALIDITY_SECONDS = 60;
const NONCE_BYTES = 16;
const ED25519_KEY_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;

// Matches the value after "sol=": an inner list of quoted component names, then its parameters, for example
// ("@method" "@path");created=1;expires=2;nonce="abc";keyid="solana:x:y";alg="ed25519"
const SIGNATURE_PARAMS = /^\(([^()]*)\)((?:;[a-z][a-z0-9_-]*=(?:"[^"\\]*"|[0-9]{1,15}))+)$/;
// Matches one parameter of that list and captures its name and its string or integer value.
const PARAMETER = /;([a-z][a-z0-9_-]*)=(?:"([^"\\]*)"|([0-9]{1,15}))/g;
// Matches one quoted component name such as "@method" or "content-digest".
const COMPONENT = /^"([a-z@][a-z0-9@_-]*)"$/;
// Matches an RFC 9421 byte sequence: base64 between two colons.
const BYTE_SEQUENCE = /^:([A-Za-z0-9+/]+={0,2}):$/;
// Matches a key id and captures its two parts: "solana:", the chain reference, a colon, and a base58 public key.
const KEY_ID = /^solana:([1-9A-HJ-NP-Za-km-z]{1,32}):([1-9A-HJ-NP-Za-km-z]{32,44})$/;
// Matches a Solana CAIP-2 chain id on its own.
const SOLANA_CHAIN = /^solana:[1-9A-HJ-NP-Za-km-z]{1,32}$/;
// Matches a nonce: base64url text carrying at least 16 random bytes (22 characters).
const NONCE = /^[A-Za-z0-9_-]{22,128}$/;

export class ProofError extends Error {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = 'ProofError';
    }
}

export interface SolanaSigner {
    /** CAIP-2 id of the Solana network the key belongs to, for example `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`. */
    chain: Caip2;
    publicKey: Uint8Array;
    sign(message: Uint8Array): Uint8Array | Promise<Uint8Array>;
}

export interface SolanaSignOptions {
    /** How long the signature stays valid. One minute unless set; never more than five. */
    validitySeconds?: number;
    /** Clock in milliseconds. Tests pass their own. */
    now?: () => number;
    /** A fixed nonce, for test vectors. A random one is generated otherwise. */
    nonce?: string;
}

export type SolanaFailReason =
    | 'signature_missing'
    | 'signature_input_invalid'
    | 'unsupported_algorithm'
    | 'invalid_keyid'
    | 'insufficient_coverage'
    | 'content_digest_required'
    | 'bad_content_digest'
    | 'invalid_time'
    | 'request_not_yet_valid'
    | 'request_expired'
    | 'request_validity_too_long'
    | 'invalid_nonce'
    | 'bad_signature'
    | 'nonce_reused'
    | 'nonce_store_unavailable';

export type SolanaVerdict =
    | { ok: true; chain: Caip2; address: string; publicKeyHex: string; created: number; expires: number }
    | { ok: false; reason: SolanaFailReason; detail?: string };

export interface SolanaVerifyOptions {
    nonceStore: NonceStore;
    /** Clock in milliseconds. Tests pass their own. */
    now?: () => number;
}

function fail(reason: SolanaFailReason, detail?: string): SolanaVerdict {
    return detail === undefined ? { ok: false, reason } : { ok: false, reason, detail };
}

/** The `Content-Digest` header value for a body, as RFC 9530 writes it. */
export function contentDigest(body: Uint8Array): string {
    return `sha-256=:${base64.encode(sha256(body))}:`;
}

/** The members of a structured-field dictionary, split at commas that are not inside quotes or parentheses. */
function dictionaryMembers(header: string): string[] {
    const members: string[] = [];
    let depth = 0;
    let quoted = false;
    let start = 0;
    for (let i = 0; i < header.length; i += 1) {
        const char = header.charAt(i);
        if (quoted) {
            if (char === '\\') i += 1;
            else if (char === '"') quoted = false;
        } else if (char === '"') quoted = true;
        else if (char === '(') depth += 1;
        else if (char === ')') depth -= 1;
        else if (char === ',' && depth === 0) {
            members.push(header.slice(start, i));
            start = i + 1;
        }
    }
    members.push(header.slice(start));
    return members.map((member) => member.trim()).filter((member) => member !== '');
}

function memberValue(header: string | null, label: string): string | null {
    if (header === null) return null;
    const prefix = `${label}=`;
    const member = dictionaryMembers(header).find((entry) => entry.startsWith(prefix));
    return member === undefined ? null : member.slice(prefix.length);
}

interface SignatureInput {
    components: string[];
    created: number;
    expires: number;
    nonce: string;
    keyId: string;
    algorithm: string;
}

function parseSignatureInput(value: string): SignatureInput | null {
    const match = SIGNATURE_PARAMS.exec(value);
    if (match === null) return null;
    const list = match[1] ?? '';
    const components: string[] = [];
    for (const item of list.split(' ').filter((entry) => entry !== '')) {
        const name = COMPONENT.exec(item)?.[1];
        if (name === undefined || components.includes(name)) return null;
        components.push(name);
    }
    const params = new Map<string, string | number>();
    for (const [, name, text, digits] of (match[2] ?? '').matchAll(PARAMETER)) {
        if (name === undefined || params.has(name)) return null;
        params.set(name, digits === undefined ? (text ?? '') : Number(digits));
    }
    const created = params.get('created');
    const expires = params.get('expires');
    const nonce = params.get('nonce');
    const keyId = params.get('keyid');
    const algorithm = params.get('alg');
    // This profile has exactly five parameters. An unknown sixth one would be signed but never understood.
    if (params.size !== 5) return null;
    if (typeof created !== 'number' || typeof expires !== 'number') return null;
    if (typeof nonce !== 'string' || typeof keyId !== 'string' || typeof algorithm !== 'string') return null;
    return { components, created, expires, nonce, keyId, algorithm };
}

/** What each signed component is worth for this request, written as RFC 9421 section 2.2 defines. */
function componentValues(request: Request, digest: string | null): Map<string, string> {
    const url = new URL(request.url);
    const values = new Map<string, string>([
        ['@method', request.method.toUpperCase()],
        ['@authority', url.host.toLowerCase()],
        ['@path', url.pathname === '' ? '/' : url.pathname],
        // A request without a query signs a lone "?", so "no query" and "empty query" cannot be confused.
        ['@query', url.search === '' ? '?' : url.search],
    ]);
    if (digest !== null) values.set(DIGEST_COMPONENT, digest);
    return values;
}

/** The exact bytes that are signed: RFC 9421 section 2.5. One line per component, then the parameters line. */
function signatureBase(components: readonly string[], values: Map<string, string>, paramsValue: string): Uint8Array {
    const lines = components.map((name) => `"${name}": ${values.get(name) ?? ''}`);
    lines.push(`"@signature-params": ${paramsValue}`);
    return new TextEncoder().encode(lines.join('\n'));
}

// The return type names the plain ArrayBuffer backing, which is what a request body must be made of.
async function bodyOf(request: Request): Promise<Uint8Array<ArrayBuffer>> {
    return new Uint8Array(await request.clone().arrayBuffer());
}

/**
 * Returns a copy of the request that carries a signature from a Solana key. Only the method, address, headers
 * and body are carried over to the copy.
 */
export async function signSolanaRequest(request: Request, signer: SolanaSigner, options: SolanaSignOptions = {}): Promise<Request> {
    if (!SOLANA_CHAIN.test(signer.chain)) throw new ProofError(`"${signer.chain}" is not a Solana chain id`);
    if (signer.publicKey.length !== ED25519_KEY_BYTES) throw new ProofError('a Solana public key is 32 bytes');
    const validity = options.validitySeconds ?? DEFAULT_VALIDITY_SECONDS;
    if (!Number.isInteger(validity) || validity < 1 || validity > MAX_VALIDITY_SECONDS) {
        throw new ProofError(`a signature may be valid for 1 to ${MAX_VALIDITY_SECONDS} seconds`);
    }
    const nonce = options.nonce ?? base64urlnopad.encode(crypto.getRandomValues(new Uint8Array(NONCE_BYTES)));
    if (!NONCE.test(nonce)) throw new ProofError('a nonce is 22 to 128 base64url characters');

    const headers = new Headers(request.headers);
    if (memberValue(headers.get('signature-input'), LABEL) !== null) throw new ProofError('the request is already signed');

    const body = await bodyOf(request);
    const components: string[] = [...REQUEST_COMPONENTS];
    let digest: string | null = null;
    if (body.length > 0) {
        digest = contentDigest(body);
        headers.set('Content-Digest', digest);
        components.push(DIGEST_COMPONENT);
    }

    const created = Math.floor((options.now ?? Date.now)() / 1000);
    const keyId = `${signer.chain}:${base58.encode(signer.publicKey)}`;
    const list = components.map((name) => `"${name}"`).join(' ');
    const paramsValue = `(${list});created=${created};expires=${created + validity};nonce="${nonce}";keyid="${keyId}";alg="${ALGORITHM}"`;
    const signature = await signer.sign(signatureBase(components, componentValues(request, digest), paramsValue));
    if (signature.length !== ED25519_SIGNATURE_BYTES) throw new ProofError('an ed25519 signature is 64 bytes');

    // Appending keeps any signature another scheme has already put on the request.
    headers.append('Signature-Input', `${LABEL}=${paramsValue}`);
    headers.append('Signature', `${LABEL}=:${base64.encode(signature)}:`);
    return new Request(request.url, { method: request.method, headers, ...(body.length > 0 ? { body } : {}) });
}

/**
 * Checks a request signed with a Solana key. On success the caller knows which key signed this exact request,
 * and nothing more: whether that key belongs to an accountable owner is the registry's question.
 */
export async function verifySolanaRequest(request: Request, options: SolanaVerifyOptions): Promise<SolanaVerdict> {
    const paramsValue = memberValue(request.headers.get('signature-input'), LABEL);
    const signatureValue = memberValue(request.headers.get('signature'), LABEL);
    if (paramsValue === null || signatureValue === null) return fail('signature_missing');

    const input = parseSignatureInput(paramsValue);
    if (input === null) return fail('signature_input_invalid');
    if (input.algorithm !== ALGORITHM) return fail('unsupported_algorithm', input.algorithm);

    const keyMatch = KEY_ID.exec(input.keyId);
    const chainReference = keyMatch?.[1];
    const address = keyMatch?.[2];
    if (chainReference === undefined || address === undefined) return fail('invalid_keyid');
    const chain: Caip2 = `solana:${chainReference}`;
    let publicKey: Uint8Array;
    try {
        publicKey = base58.decode(address);
    } catch (cause) {
        return fail('invalid_keyid', cause instanceof Error ? cause.message : 'not base58');
    }
    if (publicKey.length !== ED25519_KEY_BYTES || !ed25519.utils.isValidPublicKey(publicKey)) return fail('invalid_keyid');

    const encoded = BYTE_SEQUENCE.exec(signatureValue)?.[1];
    if (encoded === undefined) return fail('signature_input_invalid', 'the signature is not a byte sequence');
    let signature: Uint8Array;
    try {
        signature = base64.decode(encoded);
    } catch (cause) {
        return fail('signature_input_invalid', cause instanceof Error ? cause.message : 'not base64');
    }
    if (signature.length !== ED25519_SIGNATURE_BYTES) return fail('signature_input_invalid', 'the signature is not 64 bytes');

    const allowed: readonly string[] = [...REQUEST_COMPONENTS, DIGEST_COMPONENT];
    if (input.components.some((name) => !allowed.includes(name))) return fail('signature_input_invalid', 'unknown component');
    // A signature that leaves out the method, host, path or query could be moved to another request.
    if (REQUEST_COMPONENTS.some((name) => !input.components.includes(name))) return fail('insufficient_coverage');

    const now = Math.floor((options.now ?? Date.now)() / 1000);
    if (input.expires <= input.created) return fail('invalid_time');
    if (input.created > now + CLOCK_SKEW_SECONDS) return fail('request_not_yet_valid');
    if (input.expires <= now) return fail('request_expired');
    if (input.expires - input.created > MAX_VALIDITY_SECONDS) return fail('request_validity_too_long');
    if (!NONCE.test(input.nonce)) return fail('invalid_nonce');

    const body = await bodyOf(request);
    const digestHeader = request.headers.get('content-digest');
    const digestCovered = input.components.includes(DIGEST_COMPONENT);
    // An unsigned body could be swapped for another one without breaking the signature.
    if (body.length > 0 && !digestCovered) return fail('content_digest_required');
    if (digestCovered && (digestHeader === null || digestHeader.trim() !== contentDigest(body))) return fail('bad_content_digest');

    const base = signatureBase(input.components, componentValues(request, digestCovered ? contentDigest(body) : null), paramsValue);
    // Strict RFC 8032 checking, as Solana does. The library's default also accepts some non-canonical encodings.
    if (!ed25519.verify(signature, base, publicKey, { zip215: false })) return fail('bad_signature');

    // The nonce is spent only now, after the signature held. Spending it earlier would let anyone fill the store
    // with made-up nonces under somebody else's key id.
    let fresh: boolean;
    try {
        fresh = await options.nonceStore.consume(`${input.keyId}:${input.nonce}`, input.expires - now + CLOCK_SKEW_SECONDS);
    } catch (cause) {
        return fail('nonce_store_unavailable', cause instanceof Error ? cause.message : 'the nonce store failed');
    }
    if (!fresh) return fail('nonce_reused');

    return { ok: true, chain, address, publicKeyHex: bytesToHex(publicKey), created: input.created, expires: input.expires };
}
