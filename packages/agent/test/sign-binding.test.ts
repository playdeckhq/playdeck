import { ed25519 } from '@noble/curves/ed25519.js';
import { describe, expect, it } from 'vitest';

import { canonicalMessage } from '../src/canonical';
import { solanaAgentKey } from '../src/link';
import { bindingLine, signBinding } from '../src/sign-binding';

const OWNER = '3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s';
const DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';

describe('sign-binding', () => {
    it("signs the statement link would send, and prints one line the page reads back", async () => {
        const seed = new Uint8Array(32).fill(7);
        const agent = solanaAgentKey(seed);
        const signed = await signBinding(agent, DEVNET, OWNER);
        const statement = canonicalMessage({
            account: OWNER,
            contract: { index: 12801n, subindex: 0n },
            genesisHash: '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796',
            namespace: DEVNET,
            keyType: 'ed25519',
            publicKeyHex: agent.publicKeyHex,
            proofScheme: 'solana-ed25519',
        });
        expect(ed25519.verify(Buffer.from(signed.signature_hex, 'hex'), statement, Buffer.from(agent.publicKeyHex, 'hex'))).toBe(true);
        const line = bindingLine(signed);
        expect(line).not.toContain('\n');
        expect(JSON.parse(line)).toEqual({ v: 1, owner: OWNER, chain: DEVNET, address: agent.address, key_type: 'ed25519', public_key_hex: agent.publicKeyHex, proof_scheme: 'solana-ed25519', signature_hex: signed.signature_hex });
    });
});
