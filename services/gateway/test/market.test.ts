import { ETH_BADGE, ethCall, FakeRegistry, NOW, OWNER } from '@linkgate/gate/testing';
import type { GateReceipt, OwnerFact, OwnerFactsLookup } from '@linkgate/gate/web';
import type { FacilitatorClient } from '@x402/core/server';
import { describe, expect, it } from 'vitest';

import { createGateway } from '../src/app';
import { factsAskedBy, marketPriceFrom } from '../src/market';
import { NETWORK } from '../src/pay';

const ORIGIN = 'https://agents.example.com';
const LISTING = 'lst_0123456789abcdef';
const BUY = `${ORIGIN}/market/${LISTING}/buy`;
const GATE_KEY = 'test-gate-key';
const SELLER_WALLET = '4VVUdVD166jj5wgfryZG8bCmcUNcb34VGKWMhAockhP7JWRF58';
const SPONSOR = '4dNQFGn6LsqmGmXe4a949WFqq3MQCMkxpVTaqXUCcnUcxb9gtz';
const TRANSFER = '5d3fe4e771f143861d0d98b232d2d815981b10e1372e3f20fd82813fb972eb2d';
const SELLER_BADGE = 'JyP9YKdMU6vqcwZE7jxPm';
const DAY = 86_400_000;

type Listed = { payTo: string; amount_micro_ccd: string; adult_only: boolean; region_only: 'EU' | null; seller_user_id: string; badge?: string };

/** The market API as the gate sees it: a price to read and a payment to be told about. */
function api(price: Listed | 404 | 409 | 'down' | 'garbled', paid: 'ok' | 'down' = 'ok') {
    const seen: { path: string; method: string; headers: Headers; body: string }[] = [];
    const send: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        seen.push({ path: url.pathname, method: init?.method ?? 'GET', headers: new Headers(init?.headers), body: typeof init?.body === 'string' ? init.body : '' });
        if (url.pathname === `/api/market/internal/listings/${LISTING}/price`) {
            if (price === 'down') return new Response('no', { status: 500 });
            if (price === 'garbled') return Response.json({ payTo: SELLER_WALLET, amount_micro_ccd: '-5' });
            if (typeof price === 'number') return Response.json({ detail: 'no' }, { status: price });
            return Response.json(price);
        }
        if (url.pathname === '/api/market/internal/paid') {
            return paid === 'ok' ? Response.json({ deal_id: 'dl_0011223344556677', download_url: 'https://api.playdeck.co/d/once' }) : new Response('no', { status: 503 });
        }
        return new Response('not here', { status: 404 });
    };
    return { send, to: (path: string) => seen.filter((call) => call.path === path) };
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

const item = (overrides: Partial<Listed> = {}): Listed => ({ payTo: SELLER_WALLET, amount_micro_ccd: '5000000', adult_only: false, region_only: null, seller_user_id: 'seller-1', ...overrides });

/** The buyer's owner proved these facts three days ago, as the owner-facts finder would report it. */
const ownerProved =
    (...proves: OwnerFact[]): OwnerFactsLookup =>
    async () => ({
        ok: true,
        badge: ETH_BADGE,
        proves,
        provedOn: new Date(NOW() - 3 * DAY).toISOString(),
        record: '0cbe6b693bb885114e04df1e5120fc19441b404cb00675daa58f9f8f63ae4599',
        source: 'request',
    });
const adultOwner = ownerProved('adult');

function market(options: { price?: Listed | 404 | 409 | 'down' | 'garbled'; paid?: 'ok' | 'down'; settles?: boolean; ownerFacts?: OwnerFactsLookup; payments?: boolean } = {}) {
    const backend = api(options.price ?? item(), options.paid ?? 'ok');
    const bank = facilitator(options.settles ?? true);
    const written: GateReceipt[] = [];
    const app = createGateway({
        upstream: 'http://api.internal:8000',
        gateKey: GATE_KEY,
        gate: {
            network: 'testnet',
            reader: new FakeRegistry(),
            now: NOW,
            receipts: { write: async (receipt) => void written.push(receipt) },
            ...(options.ownerFacts === undefined ? {} : { ownerFacts: options.ownerFacts }),
        },
        ...(options.payments === false ? {} : { payments: { facilitator: bank.client } }),
        fetch: backend.send,
    });
    return { app, backend, bank, written };
}

function offerOf(response: Response): { resource: unknown; accepts: Record<string, unknown>[] } {
    const header = response.headers.get('payment-required');
    if (header === null) throw new Error('the answer names no price');
    return JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as { resource: unknown; accepts: Record<string, unknown>[] };
}

/** The same request again, now carrying a payment for exactly what was asked. */
function withPayment(request: Request, asked: Response): Request {
    const offer = offerOf(asked);
    const payment = { x402Version: 2, resource: offer.resource, accepted: offer.accepts[0], payload: { signedTransaction: 'a transfer signed by the buyer' } };
    const paying = new Request(request, { headers: new Headers(request.headers) });
    paying.headers.set('PAYMENT-SIGNATURE', Buffer.from(JSON.stringify(payment)).toString('base64'));
    return paying;
}

const unsigned = (): Request => new Request(BUY, { method: 'POST' });

describe('the market price as the API names it', () => {
    it('reads a price, and refuses anything that is not one', () => {
        expect(marketPriceFrom(item({ badge: SELLER_BADGE }))).toEqual({ payTo: SELLER_WALLET, amount: 5_000_000n, adultOnly: false, regionOnly: null, sellerUserId: 'seller-1', badge: SELLER_BADGE });
        expect(marketPriceFrom(item({ region_only: 'EU' })).regionOnly).toBe('EU');
        expect(() => marketPriceFrom(item({ payTo: 'nobody' }))).toThrow('not a Concordium account');
        expect(() => marketPriceFrom(item({ amount_micro_ccd: '0' }))).toThrow('above zero');
        expect(() => marketPriceFrom(item({ amount_micro_ccd: '1.5' }))).toThrow('micro CCD');
        expect(() => marketPriceFrom({ ...item(), adult_only: 'no' })).toThrow('18+');
        expect(() => marketPriceFrom(item({ seller_user_id: '' }))).toThrow('no seller');
        expect(() => marketPriceFrom(null)).toThrow('not a price');
    });

    it('refuses a price that does not say where the item may be sold', () => {
        const { region_only: _left, ...unsaid } = item();
        expect(() => marketPriceFrom(unsaid)).toThrow('which region');
        expect(() => marketPriceFrom({ ...item(), region_only: 'US' })).toThrow('which region');
        expect(() => marketPriceFrom({ ...item(), region_only: 'eu' })).toThrow('which region');
    });

    it('asks the buyer for the adult fact, then EU residence', () => {
        expect(factsAskedBy({ adultOnly: false, regionOnly: null })).toEqual([]);
        expect(factsAskedBy({ adultOnly: true, regionOnly: null })).toEqual(['adult']);
        expect(factsAskedBy({ adultOnly: false, regionOnly: 'EU' })).toEqual(['eu-residence']);
        expect(factsAskedBy({ adultOnly: true, regionOnly: 'EU' })).toEqual(['adult', 'eu-residence']);
    });
});

describe('the digital market door', () => {
    it('asks anyone for the price, paid to the seller agent\'s wallet, and names the seller\'s badge', async () => {
        const { app, backend, bank } = market({ price: item({ badge: SELLER_BADGE }) });
        const asked = await app.request(unsigned());
        expect(asked.status).toBe(402);
        const [offer] = offerOf(asked).accepts;
        expect(offer).toMatchObject({ scheme: 'exact', network: NETWORK, amount: '5000000', asset: 'CCD', payTo: SELLER_WALLET, extra: { agentBadge: SELLER_BADGE } });
        expect(backend.to(`/api/market/internal/listings/${LISTING}/price`)[0]?.headers.get('X-Gate-Key')).toBe(GATE_KEY);
        expect(backend.to('/api/market/internal/paid')).toHaveLength(0);
        expect(bank.asked).toEqual({ verify: 0, settle: 0 });
    });

    it('settles a payment, has the API record it, and hands the buyer the API\'s answer', async () => {
        const { app, backend, bank } = market();
        const asked = await app.request(unsigned());
        const bought = await app.request(withPayment(unsigned(), asked));
        expect(bought.status).toBe(200);
        expect(await bought.json()).toEqual({ deal_id: 'dl_0011223344556677', download_url: 'https://api.playdeck.co/d/once' });
        expect(bought.headers.get('payment-response')).not.toBeNull();
        expect(bank.asked).toEqual({ verify: 1, settle: 1 });
        const [report] = backend.to('/api/market/internal/paid');
        expect(report?.headers.get('X-Gate-Key')).toBe(GATE_KEY);
        expect(JSON.parse(report?.body ?? '{}')).toEqual({ listing_id: LISTING, buyer_badge: null, buyer_user_id: null, amount_micro_ccd: '5000000', transaction: TRANSFER });
    });

    it('names a signed buyer\'s badge to the API', async () => {
        const { app, backend, written } = market();
        const asked = await app.request(await ethCall({ url: BUY, method: 'POST' }));
        expect(asked.status).toBe(402);
        const bought = await app.request(withPayment(await ethCall({ url: BUY, method: 'POST' }), asked));
        expect(bought.status).toBe(200);
        expect(JSON.parse(backend.to('/api/market/internal/paid')[0]?.body ?? '{}')).toMatchObject({ buyer_badge: ETH_BADGE });
        // One line for the call shown the price, one for the call that paid.
        expect(written.map((line) => [line.allowed, line.error, line.badge])).toEqual([
            [false, 'payment_required', ETH_BADGE],
            [true, null, ETH_BADGE],
        ]);
    });

    it('does not take a signed call that fails as an unsigned one', async () => {
        const { app, backend } = market();
        const signed = await ethCall({ url: BUY, method: 'POST' });
        const forged = new Request(signed, { headers: new Headers(signed.headers) });
        forged.headers.set('Agent-Badge', 'JyP9YKdMU6vqcwZE7jxPm');
        const answer = await app.request(forged);
        expect(answer.status).toBeGreaterThanOrEqual(400);
        expect(answer.status).not.toBe(402);
        expect(answer.headers.get('payment-required')).toBeNull();
        expect(backend.to('/api/market/internal/paid')).toHaveLength(0);
    });

    it('does not record a payment that did not settle', async () => {
        const { app, backend } = market({ settles: false });
        const asked = await app.request(unsigned());
        const failed = await app.request(withPayment(unsigned(), asked));
        expect(failed.status).not.toBe(200);
        expect(backend.to('/api/market/internal/paid')).toHaveLength(0);
    });

    it('hands the buyer the transfer when the API cannot record a settled payment', async () => {
        const { app, backend } = market({ paid: 'down' });
        const asked = await app.request(unsigned());
        const answer = await app.request(withPayment(unsigned(), asked));
        expect(answer.status).toBe(502);
        expect(await answer.json()).toMatchObject({ error: 'paid_not_recorded', transaction: TRANSFER });
        expect(answer.headers.get('payment-response')).not.toBeNull();
        expect(backend.to('/api/market/internal/paid')).toHaveLength(3);
    });

    it.each([
        [404, 404, 'not_found'],
        [409, 409, 'not_for_sale'],
        ['down', 502, 'market_unreachable'],
        ['garbled', 502, 'market_unreachable'],
    ] as const)('answers a listing the API says is %s with %i, and names no price', async (said, status, error) => {
        const { app, bank } = market({ price: said });
        const answer = await app.request(unsigned());
        expect(answer.status).toBe(status);
        expect(await answer.json()).toEqual({ error });
        expect(answer.headers.get('payment-required')).toBeNull();
        expect(bank.asked).toEqual({ verify: 0, settle: 0 });
    });

    it('does not ask the API about an address that is no listing', async () => {
        const { app, backend } = market();
        for (const id of ['lst_0123', 'LST_0123456789ABCDEF', 'lst_0123456789abcdeg', '..%2Finternal']) {
            expect((await app.request(`${ORIGIN}/market/${id}/buy`, { method: 'POST' })).status).toBe(404);
        }
        expect(backend.to(`/api/market/internal/listings/${LISTING}/price`)).toHaveLength(0);
    });

    it('is closed without a facilitator: nothing can be sold', async () => {
        const { app } = market({ payments: false });
        expect((await app.request(unsigned())).status).toBe(404);
    });

    it('counts unsigned buyers per address', async () => {
        const { app } = market();
        const from = (): Request => new Request(BUY, { method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.9' } });
        for (let i = 0; i < 10; i += 1) expect((await app.request(from())).status).toBe(402);
        const limited = await app.request(from());
        expect(limited.status).toBe(429);
        expect(limited.headers.get('Retry-After')).not.toBeNull();
    });
});

describe('an 18+ item', () => {
    const adult = item({ adult_only: true });

    it('refuses an unsigned buyer before any price is named', async () => {
        const { app, bank } = market({ price: adult });
        const answer = await app.request(unsigned());
        expect(answer.status).toBe(403);
        expect(await answer.json()).toMatchObject({ error: 'adult_proof_required' });
        expect(answer.headers.get('payment-required')).toBeNull();
        expect(bank.asked).toEqual({ verify: 0, settle: 0 });
    });

    it('refuses a verified agent whose owner proved nothing', async () => {
        const { app, written } = market({ price: adult, ownerFacts: async () => null });
        const answer = await app.request(await ethCall({ url: BUY, method: 'POST' }));
        expect(answer.status).toBe(403);
        expect(await answer.json()).toMatchObject({ error: 'adult_proof_required' });
        expect(answer.headers.get('payment-required')).toBeNull();
        expect(written).toHaveLength(1);
        expect(written[0]?.allowed).toBe(false);
    });

    it('names the price to an agent whose owner proved being an adult, and sells to it', async () => {
        const { app, backend } = market({ price: adult, ownerFacts: adultOwner });
        const asked = await app.request(await ethCall({ url: BUY, method: 'POST' }));
        expect(asked.status).toBe(402);
        const bought = await app.request(withPayment(await ethCall({ url: BUY, method: 'POST' }), asked));
        expect(bought.status).toBe(200);
        expect(JSON.parse(backend.to('/api/market/internal/paid')[0]?.body ?? '{}')).toMatchObject({ buyer_badge: ETH_BADGE });
    });
});

describe('an EU-only item', () => {
    const eu = item({ region_only: 'EU' });

    it('refuses an unsigned buyer before any price is named', async () => {
        const { app, bank } = market({ price: eu });
        const answer = await app.request(unsigned());
        expect(answer.status).toBe(403);
        expect(await answer.json()).toMatchObject({ error: 'region_proof_required' });
        expect(answer.headers.get('payment-required')).toBeNull();
        expect(bank.asked).toEqual({ verify: 0, settle: 0 });
    });

    it.each([
        ['proved nothing', async () => null],
        ['proved only being an adult', ownerProved('adult')],
        ['proved EU nationality, not residence', ownerProved('eu-nationality')],
    ] as const)('refuses an agent whose owner %s', async (_name, ownerFacts) => {
        const { app, backend } = market({ price: eu, ownerFacts });
        const answer = await app.request(await ethCall({ url: BUY, method: 'POST' }));
        expect(answer.status).toBe(403);
        expect(await answer.json()).toMatchObject({ error: 'region_proof_required' });
        expect(answer.headers.get('payment-required')).toBeNull();
        expect(backend.to('/api/market/internal/paid')).toHaveLength(0);
    });

    it('names the price to an agent whose owner proved living in the EU, and sells to it', async () => {
        const { app, backend } = market({ price: eu, ownerFacts: ownerProved('eu-residence') });
        const asked = await app.request(await ethCall({ url: BUY, method: 'POST' }));
        expect(asked.status).toBe(402);
        const bought = await app.request(withPayment(await ethCall({ url: BUY, method: 'POST' }), asked));
        expect(bought.status).toBe(200);
        expect(JSON.parse(backend.to('/api/market/internal/paid')[0]?.body ?? '{}')).toMatchObject({ buyer_badge: ETH_BADGE });
    });

    it('asks an 18+ EU-only item for both, and names the one missing', async () => {
        const both = item({ adult_only: true, region_only: 'EU' });
        const adultOnly = market({ price: both, ownerFacts: ownerProved('adult') });
        expect(await (await adultOnly.app.request(await ethCall({ url: BUY, method: 'POST' }))).json()).toMatchObject({ error: 'region_proof_required' });
        const euOnly = market({ price: both, ownerFacts: ownerProved('eu-residence') });
        expect(await (await euOnly.app.request(await ethCall({ url: BUY, method: 'POST' }))).json()).toMatchObject({ error: 'adult_proof_required' });
        const proved = market({ price: both, ownerFacts: ownerProved('adult', 'eu-residence') });
        expect((await proved.app.request(await ethCall({ url: BUY, method: 'POST' }))).status).toBe(402);
    });
});
