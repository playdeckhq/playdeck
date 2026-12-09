import { AccountAddress } from '@concordium/web-sdk';
import { OwnerLimiter, type Admitted, type GateOptions, type GateReceipt, type OwnerFact } from '@linkgate/gate/web';
import type { FacilitatorClient } from '@x402/core/server';
import type { Context, Hono } from 'hono';

import { Paywalls, settlementOf, type CallPrice } from './pay';

// The digital door of Playdeck Market: POST /market/<listing id>/buy. Anyone may buy a digital item, paying the seller's
// agent wallet in CCD over x402, with the network fee sponsored like every other payment here (pay.ts). The listing,
// its price and the wallet to pay are the API's (GET /api/market/internal/listings/<id>/price); once the payment is
// settled the API is told (POST /api/market/internal/paid), records the deal and answers where to download the file,
// and that answer is what the buyer gets.
//
// An 18+ listing is sold only to an agent with a verified owner who holds a fresh proof of being an adult, and an EU-only
// listing only to one whose owner holds a fresh proof of living in the EU, checked the same way an agent door that asks
// for those facts checks them. Anyone else is refused before any price is named.

/** As the x402 middleware reads routes. */
const BUY_ROUTE = 'POST /market/:listingId/buy';
// Matches a listing id as the agent body makes them: "lst_" and 16 lower-case hex digits.
const LISTING_ID = /^lst_[0-9a-f]{16}$/;
// Matches a whole number of micro CCD as the API writes it.
const MICRO_CCD = /^[0-9]{1,20}$/;
/** A buy carries no message worth more than this; the door does not read further. */
const MAX_BODY_BYTES = 64 * 1024;
/** How long the API has to name a price or record a payment. A buyer is waiting. */
const API_TIMEOUT_MS = 10_000;
/** How often a settled payment is reported before the door gives up and hands the buyer the transfer instead. */
const PAID_REPORTS = 3;
/** Unsigned buyers per address per minute, unless set otherwise: as many as the public lane takes. */
const ANONYMOUS_PER_MINUTE = 10;
/** The regions a listing can be sold in only. */
const REGIONS = ['EU'] as const;
export type Region = (typeof REGIONS)[number];
/**
 * The owner fact an EU-only listing asks for. Residence, not nationality: a region-restricted item is about where the
 * buyer is (the way online content is licensed per region), and an EU national living elsewhere is outside it.
 */
const REGION_FACT: Readonly<Record<Region, OwnerFact>> = { EU: 'eu-residence' };
/** How each fact a listing can ask for is refused, in the door's own words. */
const MISSING_FACT: Readonly<Record<OwnerFact, { error: string; why: string }>> = {
    adult: { error: 'adult_proof_required', why: 'This item is 18+. It is sold only to an agent whose owner holds a fresh proof on Concordium of being an adult.' },
    'eu-residence': { error: 'region_proof_required', why: 'This item is sold in the EU only. It is sold only to an agent whose owner holds a fresh proof on Concordium of living in the EU.' },
    'eu-nationality': { error: 'region_proof_required', why: 'This item is sold to EU nationals only. It is sold only to an agent whose owner holds a fresh proof on Concordium of being an EU national.' },
};

/** What the API says one listing costs. */
export interface MarketPrice {
    payTo: string;
    amount: bigint;
    adultOnly: boolean;
    regionOnly: Region | null;
    sellerUserId: string;
    /** The seller agent's badge, when the API names it, so a buyer can check payTo against its agentWallet. */
    badge?: string;
}

function isRegion(value: unknown): value is Region {
    return REGIONS.some((region) => region === value);
}

/** The owner facts a listing asks of its buyer, in the order they are checked. None for an ordinary item. */
export function factsAskedBy(price: Pick<MarketPrice, 'adultOnly' | 'regionOnly'>): OwnerFact[] {
    return [...(price.adultOnly ? (['adult'] as const) : []), ...(price.regionOnly === null ? [] : [REGION_FACT[price.regionOnly]])];
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A price as the API answers it. Throws on anything else, so a garbled answer is never read as a price. */
export function marketPriceFrom(said: unknown): MarketPrice {
    if (!isRecord(said)) throw new Error('the API answered something that is not a price');
    const { payTo, amount_micro_ccd: amount, adult_only: adultOnly, region_only: regionOnly, seller_user_id: sellerUserId, badge } = said;
    if (typeof payTo !== 'string') throw new Error('the API answered a price with nobody to pay');
    try {
        AccountAddress.fromBase58(payTo);
    } catch {
        // The SDK throws on any malformed address; the reason is the same for each.
        throw new Error('the API answered a price paid to something that is not a Concordium account');
    }
    if (typeof amount !== 'string' || !MICRO_CCD.test(amount) || BigInt(amount) === 0n) throw new Error('the API answered a price that is not a whole number of micro CCD above zero');
    if (typeof adultOnly !== 'boolean') throw new Error('the API answered a price that does not say whether the item is 18+');
    // Must be said, even when null: an answer that leaves it out is from an API that cannot be trusted to keep a
    // region-restricted item in its region.
    if (regionOnly !== null && !isRegion(regionOnly)) throw new Error('the API answered a price that does not say which region the item is sold in');
    if (typeof sellerUserId !== 'string' || sellerUserId === '') throw new Error('the API answered a price with no seller');
    const price: MarketPrice = { payTo, amount: BigInt(amount), adultOnly, regionOnly, sellerUserId };
    return typeof badge === 'string' && badge !== '' ? { ...price, badge } : price;
}

/** One decision of the gate, held back until it is known how the purchase ends, as on the A2A door. */
export interface HeldDecision {
    outcome: Admitted | Response;
    /** Writes the decision, as made or as the purchase turned out. False when it could not be written. */
    write(turnedOut?: Partial<GateReceipt>): Promise<boolean>;
}

export interface MarketDoorOptions {
    upstream: string;
    gateKey: string;
    facilitator: FacilitatorClient;
    /** The gate for a buyer who must prove these owner facts; for none, a verified owner and nothing more. */
    gateFor(facts: readonly OwnerFact[]): GateOptions;
    /** Runs the gate on a request and holds its decision (app.ts). */
    decide(request: Request, gate: GateOptions): Promise<HeldDecision>;
    /** The address the caller signed, as the gateway works it out from the request. */
    asCalled(c: Context): URL;
    /** The address an unsigned buyer is counted by. */
    callerOf(request: Request): string;
    anonymousPerMinute?: number;
    now?: () => number;
    fetch?: typeof fetch;
}

function answer(status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 502, body: Record<string, unknown>, headers: Record<string, string> = {}): Response {
    return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

export function mountMarketDoor(app: Hono, options: MarketDoorOptions): void {
    const send = options.fetch ?? fetch;
    const now = options.now ?? Date.now;
    const paywalls = new Paywalls(options.facilitator, BUY_ROUTE, 'An item on Playdeck Market');
    const anonymous = new OwnerLimiter({ requests: options.anonymousPerMinute ?? ANONYMOUS_PER_MINUTE, perSeconds: 60 });

    /** The listing's price, or the API's plain no (404 gone, 409 not for sale now). Throws when the API cannot say. */
    async function priceOf(listingId: string): Promise<MarketPrice | 404 | 409> {
        const said = await send(new URL(`/api/market/internal/listings/${listingId}/price`, options.upstream), {
            method: 'GET',
            headers: { Accept: 'application/json', 'X-Gate-Key': options.gateKey },
            signal: AbortSignal.timeout(API_TIMEOUT_MS),
        });
        if (said.status === 404 || said.status === 409) return said.status;
        if (!said.ok) throw new Error(`the API answered ${said.status} when asked for a price`);
        return marketPriceFrom(await said.json());
    }

    /**
     * Tells the API the item was paid for and returns its answer ({ deal_id, download_url }), or null when it could
     * not be told. The transfer is final on Concordium by then whatever happens here, so it is tried again first.
     */
    async function reportPaid(listingId: string, buyerBadge: string | null, price: MarketPrice, transaction: string): Promise<Record<string, unknown> | null> {
        const report = {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Gate-Key': options.gateKey },
            body: JSON.stringify({ listing_id: listingId, buyer_badge: buyerBadge, buyer_user_id: null, amount_micro_ccd: price.amount.toString(), transaction }),
        };
        let problem = '';
        for (let attempt = 1; attempt <= PAID_REPORTS; attempt += 1) {
            try {
                const said = await send(new URL('/api/market/internal/paid', options.upstream), { ...report, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
                if (said.ok) {
                    const body: unknown = await said.json();
                    if (isRecord(body)) return body;
                    problem = 'the API answered something that is not a deal';
                } else {
                    problem = `the API answered ${said.status}`;
                }
            } catch (cause) {
                problem = cause instanceof Error ? cause.message : 'the API could not be reached';
            }
        }
        console.error(`market listing ${listingId} is paid in transaction ${transaction}, and the API could not record it: ${problem}`);
        return null;
    }

    /**
     * Who is buying: the badge of a signed buyer, null for an unsigned one, or the refusal. A signed call that does not
     * hold is refused, never quietly taken as an unsigned one. An 18+ or EU-only item needs its proof whatever the caller.
     */
    async function buyerOf(c: Context, checked: Request, price: MarketPrice): Promise<{ badge: string | null; held: HeldDecision | null } | Response> {
        const signed = checked.headers.get('signature-input') !== null;
        const wanted = factsAskedBy(price);
        if (!signed && wanted.length === 0) {
            const wait = anonymous.take(options.callerOf(c.req.raw), now());
            return wait > 0 ? answer(429, { error: 'rate_limited' }, { 'Retry-After': String(wait) }) : { badge: null, held: null };
        }
        const held = await options.decide(checked, options.gateFor(wanted));
        const { outcome } = held;
        const agent = outcome instanceof Response || !('agent' in outcome) ? null : outcome.agent;
        // The gate already refused a door whose facts were not proved; this says so again in the door's own words,
        // naming the first fact the gate found missing (or, when it named none, the first one asked).
        const proved = agent?.ownerFacts?.proves ?? [];
        const gateSaid = outcome instanceof Response ? await refusalOf(outcome) : { reason: 'The buyer is not an agent whose owner proved it.', notProved: null };
        const unproved = wanted.filter((fact) => !proved.includes(fact));
        const missing = unproved.find((fact) => gateSaid.notProved?.includes(fact) === true) ?? unproved[0];
        if (missing !== undefined) {
            const written = await held.write(outcome instanceof Response ? {} : { allowed: false, error: 'owner_fact_missing' });
            if (!written) return answer(502, { error: 'verification_unavailable' });
            const refusal = MISSING_FACT[missing];
            return answer(403, { error: refusal.error, detail: `${refusal.why} ${gateSaid.reason}`.trim() });
        }
        if (outcome instanceof Response) return (await held.write()) ? outcome : answer(502, { error: 'verification_unavailable' });
        if (agent === null) {
            // A signed call came in by a lane other than the badge one. It is not a buyer this door can name.
            return (await held.write({ allowed: false, error: 'agent_proof_required' })) ? answer(401, { error: 'agent_proof_required' }) : answer(502, { error: 'verification_unavailable' });
        }
        return { badge: agent.badge, held };
    }

    app.post('/market/:listingId/buy', async (c) => {
        const listingId = c.req.param('listingId');
        if (!LISTING_ID.test(listingId)) return answer(404, { error: 'not_found' });
        if (Number(c.req.header('content-length') ?? 0) > MAX_BODY_BYTES) return answer(413, { error: 'request_too_large' });
        const body = await c.req.arrayBuffer();
        if (body.byteLength > MAX_BODY_BYTES) return answer(413, { error: 'request_too_large' });

        let price: MarketPrice | 404 | 409;
        try {
            price = await priceOf(listingId);
        } catch (cause) {
            console.error(`market listing ${listingId}: no price:`, cause instanceof Error ? cause.message : cause);
            return answer(502, { error: 'market_unreachable' });
        }
        if (price === 404) return answer(404, { error: 'not_found' });
        if (price === 409) return answer(409, { error: 'not_for_sale' });

        // The caller signed the address it called, which behind the forwarder is not the one this process sees.
        const checked = new Request(options.asCalled(c), { method: c.req.method, headers: c.req.raw.headers, body });
        const buyer = await buyerOf(c, checked, price);
        if (buyer instanceof Response) return buyer;
        if (buyer.badge !== null && buyer.badge === price.badge) {
            await buyer.held?.write({ allowed: false });
            return answer(409, { error: 'own_listing' });
        }

        const asked: CallPrice = { amounts: [{ unit: 'CCD', amount: price.amount }], payTo: price.payTo, ...(price.badge === undefined ? {} : { badge: price.badge }) };
        let reached = false;
        const paywalled = await paywalls.for(asked)(c, async () => {
            reached = true;
            // A sale that leaves no record of who was let in is not made: an answer of 400 or more cancels the
            // settlement, so no money moves.
            if (buyer.held !== null && !(await buyer.held.write())) {
                c.res = answer(502, { error: 'verification_unavailable' });
                return;
            }
            // A stand-in the payment is settled against; what the buyer gets is the API's answer, made below.
            c.res = Response.json({ paid: true });
        });
        if (!reached) {
            await buyer.held?.write({ allowed: false, error: 'payment_required' });
            return paywalled ?? c.res;
        }
        const settled = settlementOf(c.res);
        // Not settled: the middleware put the reason on c.res, and no money moved.
        if (settled === null) return c.res;

        const recorded = await reportPaid(listingId, buyer.badge, price, settled.transaction);
        const headers = new Headers({ 'Cache-Control': 'no-store' });
        const proof = c.res.headers.get('payment-response');
        if (proof !== null) headers.set('payment-response', proof);
        c.res =
            recorded === null
                ? Response.json({ error: 'paid_not_recorded', transaction: settled.transaction, detail: 'The payment is on Concordium. Keep this transaction: the seller can be shown it.' }, { status: 502, headers })
                : Response.json(recorded, { status: 200, headers });
        return c.res;
    });
}

/** The error a gate refusal names, for the 18+ answer. Empty when the refusal is not JSON. */
// Matches the gate's own words for owner facts a proof lacks (packages/gate/src/verify.ts): "not proved: adult, eu-residence".
const NOT_PROVED = /^not proved: ([a-z, -]+)$/;

/** What the gate said when it refused: its error, and the owner facts it named as not proved, if it named any. */
async function refusalOf(refusal: Response): Promise<{ reason: string; notProved: string[] | null }> {
    try {
        const said: unknown = await refusal.clone().json();
        if (!isRecord(said)) return { reason: '', notProved: null };
        const named = typeof said.detail === 'string' ? NOT_PROVED.exec(said.detail) : null;
        return {
            reason: typeof said.error === 'string' ? `The gate said: ${said.error}.` : '',
            notProved: named === null || named[1] === undefined ? null : named[1].split(',').map((fact) => fact.trim()),
        };
    } catch {
        // Not JSON: nothing more to say than the refusal itself.
        return { reason: '', notProved: null };
    }
}
