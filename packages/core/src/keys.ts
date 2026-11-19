import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { base58 } from '@scure/base';

import type { ExternalKey } from './types';

const HEX = /^[0-9a-fA-F]+$/;
const ED25519_KEY_BYTES = 32;

export class KeyError extends Error {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = 'KeyError';
    }
}

function parseHex(value: string, what: string): Uint8Array {
    const hex = value.startsWith('0x') ? value.slice(2) : value;
    if (hex.length === 0 || hex.length % 2 !== 0 || !HEX.test(hex)) {
        throw new KeyError(`${what} is not valid hex`);
    }
    return hexToBytes(hex);
}

/** Both encodings of one secp256k1 public key. Accepts either encoding as input. */
export function secp256k1Forms(publicKeyHex: string): { compressed: string; uncompressed: string } {
    const bytes = parseHex(publicKeyHex, 'secp256k1 public key');
    try {
        const point = secp256k1.Point.fromBytes(bytes);
        return { compressed: bytesToHex(point.toBytes(true)), uncompressed: bytesToHex(point.toBytes(false)) };
    } catch (cause) {
        throw new KeyError('secp256k1 public key is not a point on the curve', { cause });
    }
}

/** EIP-55 mixed-case form of a 20-byte address given as lower-case hex without `0x`. */
function toChecksumAddress(lowerHex: string): `0x${string}` {
    const hash = bytesToHex(keccak_256(new TextEncoder().encode(lowerHex)));
    let out = '';
    for (let i = 0; i < lowerHex.length; i += 1) {
        const char = lowerHex.charAt(i);
        out += Number.parseInt(hash.charAt(i), 16) >= 8 ? char.toUpperCase() : char;
    }
    return `0x${out}`;
}

export function evmAddressFromPublicKey(publicKeyHex: string): `0x${string}` {
    const { uncompressed } = secp256k1Forms(publicKeyHex);
    // An Ethereum address is the last 20 bytes of keccak256 over the 64 key bytes, without the 0x04 prefix.
    const digest = keccak_256(hexToBytes(uncompressed).subarray(1));
    return toChecksumAddress(bytesToHex(digest.subarray(12)));
}

export function solanaAddressFromPublicKey(publicKeyHex: string): string {
    const bytes = parseHex(publicKeyHex, 'ed25519 public key');
    if (bytes.length !== ED25519_KEY_BYTES) {
        throw new KeyError(`ed25519 public key must be ${ED25519_KEY_BYTES} bytes, got ${bytes.length}`);
    }
    return base58.encode(bytes);
}

export type ChainFamily = 'eip155' | 'solana' | 'other';

export function chainFamily(namespace: string): ChainFamily {
    if (namespace.startsWith('eip155:')) return 'eip155';
    if (namespace.startsWith('solana:')) return 'solana';
    return 'other';
}

/**
 * The address a bound key controls on its own chain, or `null` for chain families we do not derive yet.
 * Always derived from the key itself: an address stored next to a key proves nothing.
 */
export function addressForKey(key: ExternalKey): string | null {
    const family = chainFamily(key.namespace);
    if (family === 'eip155' && key.keyType !== 'ed25519') return evmAddressFromPublicKey(key.publicKeyHex);
    if (family === 'solana' && key.keyType === 'ed25519') return solanaAddressFromPublicKey(key.publicKeyHex);
    return null;
}

/** True when two keys are the same key, whatever secp256k1 encoding each one uses. */
export function sameKey(a: ExternalKey, b: ExternalKey): boolean {
    if (a.namespace !== b.namespace) return false;
    const aIsEd = a.keyType === 'ed25519';
    const bIsEd = b.keyType === 'ed25519';
    if (aIsEd !== bIsEd) return false;
    if (aIsEd) return a.publicKeyHex.toLowerCase() === b.publicKeyHex.toLowerCase();
    return secp256k1Forms(a.publicKeyHex).compressed === secp256k1Forms(b.publicKeyHex).compressed;
}
