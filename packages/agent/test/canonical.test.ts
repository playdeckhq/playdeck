import { ETH_ACCOUNT, OWNER } from '@linkgate/gate/testing';
import { describe, expect, it } from 'vitest';

import { accountBytes, canonicalMessage } from '../src';

const INPUT = {
    account: OWNER,
    contract: { index: 12801n, subindex: 0n },
    genesisHash: '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796',
    namespace: 'eip155:84532',
    keyType: 'secp256k1-uncompressed',
    publicKeyHex: ETH_ACCOUNT.publicKey.slice(2),
    proofScheme: 'ethereum-personal-sign',
};

// What Concordium's registry service returned from build_cis8_canonical_bytes for exactly this input, on testnet,
// on 19 November 2026. The local builder has to produce the same 251 bytes.
const FROM_THE_SERVICE =
    '4349532d382f76312f63616e6f6e6963616c5e8719cbfec3d09b2591db5c0dd34406bed70f7c0dcb679835c7259c7f7b2151013200000000000000000000000000004221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f7960c0000006569703135353a38343533320c0000006569703135353a383435333216000000736563703235366b312d756e636f6d7072657373656441000000048318535b54105d4a7aae60c08fc45f9687181b4fdfc625bd1a753fa7397fed753547f11ca8696646f2f3acb08e31016afac23e630c5d11f59f61fef57b0d2aa516000000657468657265756d2d706572736f6e616c2d7369676e';

describe('the statement an agent key signs', () => {
    it('is built here byte for byte as the registry service builds it', () => {
        expect(Buffer.from(canonicalMessage(INPUT)).toString('hex')).toBe(FROM_THE_SERVICE);
    });

    it('changes when the owner, the key, the chain or the network changes', () => {
        const base = Buffer.from(canonicalMessage(INPUT)).toString('hex');
        const other = (change: Partial<typeof INPUT>) => Buffer.from(canonicalMessage({ ...INPUT, ...change })).toString('hex');
        expect(other({ account: '3PCgZjfKpq2RGZzoBrqwqJKuZkrr6Y7Ztiu9pyf2QQB9wN2BsL' })).not.toBe(base);
        expect(other({ namespace: 'eip155:1' })).not.toBe(base);
        expect(other({ genesisHash: '00'.repeat(32) })).not.toBe(base);
        expect(other({ publicKeyHex: `04${'11'.repeat(64)}` })).not.toBe(base);
    });

    it('refuses an account address with a mistyped character', () => {
        const mistyped = `${OWNER.slice(0, -1)}${OWNER.endsWith('s') ? 't' : 's'}`;
        expect(() => accountBytes(mistyped)).toThrow('not a Concordium account');
        expect(() => accountBytes('not-an-account')).toThrow('not a Concordium account');
        expect(accountBytes(OWNER)).toHaveLength(32);
    });

    it('refuses a key or a genesis hash that is not hex of the right length', () => {
        expect(() => canonicalMessage({ ...INPUT, publicKeyHex: 'zz' })).toThrow('not written in hex');
        expect(() => canonicalMessage({ ...INPUT, genesisHash: 'abcd' })).toThrow('32 bytes');
    });
});
