import { describe, expect, it } from 'vitest';

import { addressForKey, evmAddressFromPublicKey, KeyError, sameKey, secp256k1Forms, solanaAddressFromPublicKey } from '../src/keys';
import { AGENT_KEY, BOUND_KEY, COMPRESSED, EVM_ADDRESS, UNCOMPRESSED } from './fixtures';

/** Public key of private key 1 (the curve's generator point) and its well-known Ethereum address. */
const GENERATOR =
    '0479be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8';
const GENERATOR_ADDRESS = '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf';

describe('secp256k1Forms', () => {
    it('gives both encodings from either one', () => {
        expect(secp256k1Forms(UNCOMPRESSED)).toEqual({ compressed: COMPRESSED, uncompressed: UNCOMPRESSED });
        expect(secp256k1Forms(COMPRESSED)).toEqual({ compressed: COMPRESSED, uncompressed: UNCOMPRESSED });
    });

    it('accepts a 0x prefix and upper case', () => {
        expect(secp256k1Forms(`0x${COMPRESSED.toUpperCase()}`).compressed).toBe(COMPRESSED);
    });

    it.each(['', 'zz', '02', `02${'00'.repeat(32)}`, COMPRESSED.slice(0, -1)])('rejects %j', (input) => {
        expect(() => secp256k1Forms(input)).toThrow(KeyError);
    });
});

describe('evmAddressFromPublicKey', () => {
    it('matches the address the registry stores for a real testnet key', () => {
        expect(evmAddressFromPublicKey(UNCOMPRESSED).toLowerCase()).toBe(EVM_ADDRESS);
        expect(evmAddressFromPublicKey(COMPRESSED).toLowerCase()).toBe(EVM_ADDRESS);
    });

    it('applies the EIP-55 checksum casing', () => {
        expect(evmAddressFromPublicKey(GENERATOR)).toBe(GENERATOR_ADDRESS);
    });
});

describe('solanaAddressFromPublicKey', () => {
    it('is the base58 form of the 32 key bytes', () => {
        expect(solanaAddressFromPublicKey('00'.repeat(32))).toBe('1'.repeat(32));
    });

    it('rejects a key of the wrong length', () => {
        expect(() => solanaAddressFromPublicKey('00'.repeat(31))).toThrow(KeyError);
    });
});

describe('addressForKey', () => {
    it('derives an EVM address for an eip155 key', () => {
        expect(addressForKey(AGENT_KEY)?.toLowerCase()).toBe(EVM_ADDRESS);
    });

    it('derives a Solana address for a solana ed25519 key', () => {
        expect(addressForKey({ namespace: 'solana:mainnet', keyType: 'ed25519', publicKeyHex: '00'.repeat(32) })).toBe('1'.repeat(32));
    });

    it('returns null for a chain family it does not derive', () => {
        expect(addressForKey({ namespace: 'cosmos:cosmoshub-4', keyType: 'secp256k1-compressed', publicKeyHex: COMPRESSED })).toBeNull();
    });
});

describe('sameKey', () => {
    it('treats the two secp256k1 encodings of one key as equal', () => {
        expect(sameKey(AGENT_KEY, BOUND_KEY)).toBe(true);
    });

    it('is false across namespaces, because a binding is made per chain', () => {
        expect(sameKey(AGENT_KEY, { ...BOUND_KEY, namespace: 'eip155:1' })).toBe(false);
    });

    it('is false for different keys and for different curves', () => {
        expect(sameKey(AGENT_KEY, { ...BOUND_KEY, publicKeyHex: GENERATOR })).toBe(false);
        expect(sameKey(AGENT_KEY, { namespace: 'eip155:8453', keyType: 'ed25519', publicKeyHex: '00'.repeat(32) })).toBe(false);
    });
});
