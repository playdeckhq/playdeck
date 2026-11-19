import { ETH_BADGE, ethCall, FakeRegistry, NOW, OWNER } from '@linkgate/gate/testing';
import type { GateReceipt } from '@linkgate/gate/web';
import type { FacilitatorClient } from '@x402/core/server';
import { describe, expect, it } from 'vitest';

import { createGateway } from '../src/app';
import { CallPrices, NETWORK, Paywalls, settlementOf } from '../src/pay';

const USER = '3c000ac7-9ca4-493c-8d8e-89cdc5d45b60';
const ORIGIN = 'https://agents.example.com';
const A2A = `${ORIGIN}/api/persona/${USER}/a2a/v1`;
const PUSH = `${ORIGIN}/api/persona/push/${USER}`;
const GATE_KEY = 'test-gate-key';
const RPC = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tasks/get', params: { id: 'none' } });

// A well-formed account for the sponsor in these tests. No funds, no key here.
const SPONSOR = '4dNQFGn6LsqmGmXe4a949WFqq3MQCMkxpVTaqXUCcnUcxb9gtz';
const TRANSFER = '5d3fe4e771f143861d0d98b232d2d815981b10e1372e3f20fd82813fb972eb2d';

type Priced = { micro_ccd: string | null; pay_to: string | null };

/** The persona API as the gateway sees it: a price to read, a payment to be told about, and the persona itself. */
function api(price: Priced | 'down', persona: () => Response = () => Response.json({ jsonrpc: '2.0', id: 1, result: 'from the persona' })) {
    const seen: { path: string; method: string; headers: Headers; body: string }[] = [];
    const send: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const body = typeof init?.body === 'string' ? init.body : init?.body instanceof ArrayBuffer ? new TextDecoder().decode(init.body) : '';
        seen.push({ path: url.pathname, method: init?.method ?? 'GET', headers: new Headers(init?.headers), body });
        if (url.pathname.endsWith('/price')) return price === 'down' ? new Response('no', { status: 500 }) : Response.json(price);
        if (url.pathname.endsWith('/paid')) return Response.json({ recorded: true });
        return persona();
    };
    const to = (ending: string) => seen.filter((call) => call.path.endsWith(ending));
    return { send, to };
}

/** A facilitator that accepts whatever it is shown, and counts what it was asked. */
function facilitator(settles = true) {
    const asked = { verify: 0, settle: 0 };
    const client: FacilitatorClient = {
        verify: async () => {
            asked.verify += 1;
            return { isValid: true, payer: OWNER };
        },
        settle: async () => {
            asked.settle += 1;
            return settles
                ? { success: true, transaction: TRANSFER, network: NETWORK, payer: OWNER }
                : { success: false, errorReason: 'insufficient_funds', transaction: '', network: NETWORK, payer: OWNER };
        },
        getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK, extra: { feePayer: SPONSOR } }], extensions: [], signers: { 'ccd:*': [SPONSOR] } }),
    };
    return { client, asked };
}

function shop(options: { price?: Priced | 'down'; persona?: () => Response; settles?: boolean } = {}) {
    const backend = api(options.price ?? { micro_ccd: '20000', pay_to: OWNER }, options.persona);
    const bank = facilitator(options.settles ?? true);
    const written: GateReceipt[] = [];
    const app = createGateway({
        upstream: 'http://persona.internal:8000',
        gateKey: GATE_KEY,
        gate: { network: 'testnet', reader: new FakeRegistry(), now: NOW, receipts: { write: async (receipt) => void written.push(receipt) } },
        payments: { facilitator: bank.client },
        fetch: backend.send,
    });
    return { app, backend, bank, written };
}

/** What a 402 asks for, read from its header the way a buyer's library does. */
function offerOf(response: Response): { accepts: Record<string, unknown>[] } & Record<string, unknown> {
    const header = response.headers.get('payment-required');
    if (header === null) throw new Error('the answer names no price');
    return JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as { accepts: Record<string, unknown>[] };
}

/** The same call again, now carrying a payment for exactly what was asked. */
async function paying(url: string, asked: Response): Promise<Request> {
    const offer = offerOf(asked);
    const payment = { x402Version: 2, resource: offer.resource, accepted: offer.accepts[0], payload: { signedTransaction: 'a transfer signed by the buyer' } };
    const signed = await ethCall({ url, body: RPC });
    const request = new Request(signed, { headers: new Headers(signed.headers) });
    request.headers.set('PAYMENT-SIGNATURE', Buffer.from(JSON.stringify(payment)).toString('base64'));
    return request;
}

describe('a persona with a price on its calls', () => {
    it('names no price to a caller that has not shown who it is', async () => {
        const { app, backend, written } = shop();
        const response = await app.request(A2A, { method: 'POST', body: RPC });
        expect(response.status).toBe(401);
        expect(response.headers.get('payment-required')).toBeNull();
        expect(backend.to('/price')).toHaveLength(0);
        expect(written.map((line) => [line.allowed, line.error])).toEqual([[false, 'agent_proof_required']]);
    });

    it('asks a verified caller to pay the owner first, and writes down that it did', async () => {
        const { app, backend, bank, written } = shop();
        const response = await app.request(await ethCall({ url: A2A, body: RPC }));

        expect(response.status).toBe(402);
        const [asked] = offerOf(response).accepts;
        expect(asked).toMatchObject({ scheme: 'exact', network: NETWORK, amount: '20000', asset: 'CCD', payTo: OWNER });
        expect(backend.to('/a2a/v1')).toHaveLength(0);
        expect(bank.asked).toEqual({ verify: 0, settle: 0 });
        // The caller passed every check of the gate, and still was not let through.
        expect(written).toHaveLength(1);
        expect(written[0]).toMatchObject({ allowed: false, error: 'payment_required', badge: ETH_BADGE, ownerAccount: OWNER });
    });

    it('passes a paid call on, settles the payment and tells the API who paid', async () => {
        const { app, backend, bank, written } = shop();
        const asked = await app.request(await ethCall({ url: A2A, body: RPC }));
        const response = await app.request(await paying(A2A, asked));

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ jsonrpc: '2.0', id: 1, result: 'from the persona' });
        expect(settlementOf(response)).toEqual({ transaction: TRANSFER });
        expect(bank.asked).toEqual({ verify: 1, settle: 1 });

        const [call] = backend.to('/a2a/v1');
        expect(backend.to('/a2a/v1')).toHaveLength(1);
        expect(call?.body).toBe(RPC);
        expect(call?.headers.get('X-Verified-Agent-Badge')).toBe(ETH_BADGE);

        const [report] = backend.to('/paid');
        expect(backend.to('/paid')).toHaveLength(1);
        expect(report?.path).toBe(`/api/concordium/${USER}/paid`);
        expect(report?.headers.get('X-Gate-Key')).toBe(GATE_KEY);
        expect(JSON.parse(report?.body ?? '')).toEqual({ badge: ETH_BADGE, micro_ccd: '20000', transaction: TRANSFER });

        expect(written.map((line) => [line.allowed, line.error])).toEqual([
            [false, 'payment_required'],
            [true, null],
        ]);
    });

    it('charges nothing when the persona did not answer', async () => {
        const { app, backend, bank } = shop({ persona: () => new Response('down', { status: 500 }) });
        const asked = await app.request(await ethCall({ url: A2A, body: RPC }));
        const response = await app.request(await paying(A2A, asked));

        expect(response.status).toBe(500);
        expect(bank.asked.settle).toBe(0);
        expect(backend.to('/paid')).toHaveLength(0);
    });

    it('does not report a payment that did not settle', async () => {
        const { app, backend, bank } = shop({ settles: false });
        const asked = await app.request(await ethCall({ url: A2A, body: RPC }));
        const response = await app.request(await paying(A2A, asked));

        expect(response.status).toBe(402);
        expect(bank.asked.settle).toBe(1);
        expect(backend.to('/paid')).toHaveLength(0);
    });

    it('lets everyone through free when the owner has set no price', async () => {
        const { app, backend, bank, written } = shop({ price: { micro_ccd: null, pay_to: null } });
        const response = await app.request(await ethCall({ url: A2A, body: RPC }));

        expect(response.status).toBe(200);
        expect(response.headers.get('payment-required')).toBeNull();
        expect(backend.to('/a2a/v1')).toHaveLength(1);
        expect(bank.asked).toEqual({ verify: 0, settle: 0 });
        expect(written.map((line) => line.allowed)).toEqual([true]);
    });

    it('passes nothing on when it cannot learn the price', async () => {
        const { app, backend } = shop({ price: 'down' });
        const response = await app.request(await ethCall({ url: A2A, body: RPC }));

        expect(response.status).toBe(502);
        expect(backend.to('/a2a/v1')).toHaveLength(0);
    });

    it('never charges for a push, which brings back work the persona asked for', async () => {
        const { app, backend } = shop();
        const response = await app.request(await ethCall({ url: PUSH, body: RPC }));

        expect(response.status).toBe(200);
        expect(backend.to('/price')).toHaveLength(0);
        expect(backend.to(`/push/${USER}`)).toHaveLength(1);
    });

    it('asks the API for a price once, then remembers it for a while', async () => {
        const { app, backend } = shop();
        await app.request(await ethCall({ url: A2A, body: RPC }));
        await app.request(await ethCall({ url: A2A, body: RPC }));
        expect(backend.to('/price')).toHaveLength(1);
    });
});

describe('prices and paywalls', () => {
    it('asks again once a price is older than half a minute', async () => {
        let now = 0;
        let asked = 0;
        const prices = new CallPrices(
            async () => {
                asked += 1;
                return asked === 1 ? null : { microCcd: 20_000n, payTo: OWNER };
            },
            () => now
        );
        expect(await prices.of(USER)).toBeNull();
        now = 29_000;
        expect(await prices.of(USER)).toBeNull();
        now = 31_000;
        expect(await prices.of(USER)).toEqual({ microCcd: 20_000n, payTo: OWNER });
        expect(asked).toBe(2);
    });

    it('does not remember a failure', async () => {
        let asked = 0;
        const prices = new CallPrices(async () => {
            asked += 1;
            if (asked === 1) throw new Error('down');
            return null;
        });
        await expect(prices.of(USER)).rejects.toThrow('down');
        expect(await prices.of(USER)).toBeNull();
    });

    it('makes one paywall for each owner and price, and reuses it', () => {
        const paywalls = new Paywalls(facilitator().client, 'POST /api/persona/:userId/a2a/v1', 'A call to a persona');
        const first = paywalls.for({ microCcd: 20_000n, payTo: OWNER });
        expect(paywalls.for({ microCcd: 20_000n, payTo: OWNER })).toBe(first);
        expect(paywalls.for({ microCcd: 30_000n, payTo: OWNER })).not.toBe(first);
        expect(paywalls.for({ microCcd: 20_000n, payTo: SPONSOR })).not.toBe(first);
    });

    it('reads a settled transfer from an answer, and nothing from anything else', () => {
        const header = (value: unknown) => new Response('', { headers: { 'PAYMENT-RESPONSE': Buffer.from(JSON.stringify(value)).toString('base64') } });
        expect(settlementOf(header({ success: true, transaction: TRANSFER }))).toEqual({ transaction: TRANSFER });
        expect(settlementOf(header({ success: false, transaction: TRANSFER }))).toBeNull();
        expect(settlementOf(header({ success: true }))).toBeNull();
        expect(settlementOf(new Response('', { headers: { 'PAYMENT-RESPONSE': 'not base64 json' } }))).toBeNull();
        expect(settlementOf(new Response(''))).toBeNull();
    });
});
