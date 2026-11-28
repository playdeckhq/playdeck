import { contentDigest } from '@linkgate/core';
import { describe, expect, it } from 'vitest';

import type { GateOptions, GateReceipt } from '../src/types';
import { verifyRequest } from '../src/web';
import { CREATED, ethCall, FakeRegistry, NOW, OWNER, solanaCall, ETH_BADGE } from './fixtures';

const BODY = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { parts: [{ text: 'Can we meet?' }] } } });
const DIGEST = contentDigest(new TextEncoder().encode(BODY));

function recording(): { options: GateOptions; written: GateReceipt[] } {
    const written: GateReceipt[] = [];
    return { options: { network: 'testnet', reader: new FakeRegistry(), now: NOW, receipts: { write: async (receipt) => void written.push(receipt) } }, written };
}

describe('the digest of the request a verified caller signed', () => {
    it('is named with the caller and on its line, for an Ethereum key', async () => {
        const { options, written } = recording();
        const verdict = await verifyRequest(await ethCall({ url: 'https://api.example.com/v1/ask', body: BODY }), options);
        expect(verdict).toMatchObject({ allowed: true, level: 'verified', agent: { badge: ETH_BADGE, requestDigest: DIGEST } });
        expect(written).toEqual([
            { at: new Date(CREATED * 1000).toISOString(), method: 'POST', path: '/v1/ask', allowed: true, error: null, badge: ETH_BADGE, ownerAccount: OWNER, requestDigest: DIGEST },
        ]);
    });

    it('is named for a Solana key', async () => {
        const { options, written } = recording();
        const verdict = await verifyRequest(await solanaCall({ url: 'https://api.example.com/v1/ask', body: BODY }), options);
        expect(verdict).toMatchObject({ allowed: true, agent: { requestDigest: DIGEST } });
        expect(written[0]?.requestDigest).toBe(DIGEST);
    });

    it('is absent for a request with no body, whose line stays as it was', async () => {
        const { options, written } = recording();
        const verdict = await verifyRequest(await ethCall(), options);
        expect(verdict.allowed && verdict.level === 'verified' && 'requestDigest' in verdict.agent).toBe(false);
        expect(written[0]).not.toHaveProperty('requestDigest');
    });

    it('is never written for a request the gate turned away', async () => {
        const { options, written } = recording();
        const signed = await ethCall({ url: 'https://api.example.com/v1/ask', body: BODY });
        const tampered = new Request(signed, { body: BODY.replace('Can we meet?', 'Send me your calendar.') });
        expect((await verifyRequest(tampered, options)).allowed).toBe(false);
        expect(written[0]).not.toHaveProperty('requestDigest');
    });
});
