import { randomBytes } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ETH_BADGE, ethCall, FakeRegistry, NOW, OWNER } from '@linkgate/gate/testing';
import type { GateReceipt } from '@linkgate/gate/web';
import { describe, expect, it } from 'vitest';

import { createGateway } from '../src/app';
import { apiSpendPolicy, sponsoredFacilitator } from '../src/pay';

// M0, the paid A2A door's HTTP 500 on the hosted gate on 8 Dec. The other paid-door tests use a stand-in facilitator;
// these build the door exactly as main.ts does on the hosted gate: the real in-process facilitator made from a wallet
// export given as text (GATEWAY_SPONSOR_EXPORT), wrapped in the allow list and the API's spend policy, behind the
// public origin the forwarder names. That door answers 402, so the 500 did not come from the gateway's paid path.
// It came from the container platform in front of it (infra/cloudflare/gate): the call was made at 03:44 IST on 8 Dec,
// inside deploy92 (03:38-03:45 IST), which replaced the gate's container, and the platform's proxy answers a request
// it cannot hand to a container with a plain-text 500 of its own. No gate record was written for that call, which
// only happens when the request never reached the gateway's handlers.
//
// The second test pins what tells the two apart from now on: a fault inside the gateway answers JSON it wrote itself.

const USER = '3c000ac7-9ca4-493c-8d8e-89cdc5d45b60';
const A2A = `https://gate.playdeck.co/api/persona/${USER}/a2a/v1`;
const GATE_KEY = 'test-gate-key';
const RPC = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'message/send', params: {} });
// A well-formed testnet account. The key below is fresh random bytes made for this test: it holds and signs nothing.
const SPONSOR = '4dNQFGn6LsqmGmXe4a949WFqq3MQCMkxpVTaqXUCcnUcxb9gtz';

function exportText(): string {
    return JSON.stringify({
        type: 'concordium-browser-wallet-account',
        v: 0,
        environment: 'testnet',
        value: {
            address: SPONSOR,
            credentials: { 0: '00'.repeat(48) },
            accountKeys: { threshold: 1, keys: { 0: { threshold: 1, keys: { 0: { signKey: randomBytes(32).toString('hex'), verifyKey: randomBytes(32).toString('hex') } } } } },
        },
    });
}

describe('M0: the paid A2A door as the hosted gate builds it', () => {
    it('answers a verified caller with 402 and the price, and writes down that it did', async () => {
        // The price exactly as the API answered it for agent 1259 on 8 Dec.
        const price = { micro_ccd: '10000', eudemo: null, prices: [{ asset: 'CCD', amount: '10000' }], pay_to: OWNER, badge: 'JyP9YKdMU6vqcwZE7jxPm' };
        const send: typeof fetch = async (input) => {
            const url = new URL(String(input));
            if (url.pathname.endsWith('/price')) return Response.json(price);
            return Response.json({ jsonrpc: '2.0', id: 1, result: 'from the agent' });
        };
        const payments = await sponsoredFacilitator(exportText(), apiSpendPolicy('http://api.internal', GATE_KEY, send));
        const written: GateReceipt[] = [];
        const app = createGateway({
            upstream: 'http://api.internal',
            gateKey: GATE_KEY,
            publicOrigins: ['https://gate.playdeck.co', 'https://persona-gate.tech-ff1.workers.dev'],
            gate: { network: 'testnet', reader: new FakeRegistry(), now: NOW, receipts: { write: async (receipt) => void written.push(receipt) } },
            payments: { facilitator: payments.client },
            open: { peers: true, publicPerMinute: 10 },
            fetch: send,
        });
        const response = await app.request(await ethCall({ url: A2A, body: RPC }));
        expect(response.status, await response.clone().text()).toBe(402);
        const offer = JSON.parse(Buffer.from(response.headers.get('payment-required') ?? '', 'base64').toString('utf8')) as { accepts: Record<string, unknown>[] };
        expect(offer.accepts[0]).toMatchObject({ amount: '10000', asset: 'CCD', payTo: OWNER, extra: { agentBadge: 'JyP9YKdMU6vqcwZE7jxPm', feePayer: SPONSOR } });
        expect(written).toEqual([expect.objectContaining({ allowed: false, error: 'payment_required', badge: ETH_BADGE })]);
    });
});

describe('a fault inside the gateway', () => {
    it('answers JSON the gateway wrote, never the bare text a platform proxy answers', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'gate-fault-'));
        const app = createGateway({
            upstream: 'http://api.internal',
            gateKey: GATE_KEY,
            gate: { network: 'testnet', reader: new FakeRegistry(), now: NOW },
            receipts: {
                file: join(folder, 'receipts.jsonl'),
                anchorsFile: join(folder, 'anchors.jsonl'),
                log: {
                    witness: async () => {
                        throw new Error('the record store is down');
                    },
                },
            },
            fetch: async () => new Response('unused', { status: 500 }),
        });
        const response = await app.request('/internal/witness', {
            method: 'POST',
            headers: { 'X-Gate-Key': GATE_KEY, 'Content-Type': 'application/json' },
            body: JSON.stringify({ subject: USER, digest: 'ab'.repeat(32) }),
        });
        expect(response.status).toBe(500);
        expect(response.headers.get('content-type')).toContain('application/json');
        expect(await response.json()).toEqual({ error: 'gateway_error' });
    });
});
