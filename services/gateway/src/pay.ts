
import { buildAccountSigner, parseWallet } from '@concordium/web-sdk';
import { CONCORDIUM_TESTNET_CAIP2, getConcordiumGrpcUrl, parseGrpcUrl, toConcordiumFacilitatorSigner } from '@x402/concordium';
import { ExactConcordiumScheme as FacilitatorScheme } from '@x402/concordium/exact/facilitator';
import { ExactConcordiumScheme as SellerScheme } from '@x402/concordium/exact/server';
import { x402Facilitator } from '@x402/core/facilitator';
import { x402ResourceServer, type FacilitatorClient } from '@x402/core/server';
import { paymentMiddleware } from '@x402/hono';
import type { MiddlewareHandler } from 'hono';
import { walletExport } from './settings';

// Payments between agents, the x402 way, on Concordium testnet.
//
// A seller answers an unpaid request with 402 and its price. The buyer signs a transfer and sends it along with
// the request. A facilitator checks that transfer, adds its own signature as sponsor and puts it on chain: the
// sponsor pays the network fee, so the buyer needs no CCD for fees and the seller gets the full price.
//
// Concordium runs no public facilitator, and the package is written for operators to run their own. This module
// is one, held in this process: no second service to reach and no API key to ask anyone for.

/** The one network this build pays on. */
export const NETWORK = CONCORDIUM_TESTNET_CAIP2;

/** Micro CCD in one CCD. Prices are whole numbers of micro CCD, never fractions of a CCD. */
export const MICRO_CCD_PER_CCD = 1_000_000n;

/**
 * A facilitator whose sponsor is the account in a wallet export, named as a file or given as its text. Only a
 * testnet account is accepted: this build has no reason to spend real funds, and a wrong file must not make it.
 */
export async function sponsoredFacilitator(exportFile: string): Promise<{ client: FacilitatorClient; sponsor: string }> {
    const text = await walletExport(exportFile);
    const parsed = JSON.parse(text) as { environment?: string; value?: { address?: string } };
    if (parsed.environment !== 'testnet' || typeof parsed.value?.address !== 'string') {
        throw new Error('the wallet export for sponsoring fees is not a testnet account');
    }
    const sponsor = parsed.value.address;
    const [host, port] = parseGrpcUrl(getConcordiumGrpcUrl(NETWORK));
    const signer = toConcordiumFacilitatorSigner(sponsor, buildAccountSigner(parseWallet(text)), { host, port, useTls: true, network: NETWORK });
    const facilitator = new x402Facilitator().register(NETWORK, new FacilitatorScheme({ signer }));
    return {
        sponsor,
        // The seller's side talks to a facilitator through this small interface. Here the calls stay in process.
        client: {
            verify: (payload, requirements) => facilitator.verify(payload, requirements),
            settle: (payload, requirements) => facilitator.settle(payload, requirements),
            getSupported: async () => facilitator.getSupported() as Awaited<ReturnType<FacilitatorClient['getSupported']>>,
        },
    };
}

export interface PaidRoute {
    /** As the x402 middleware reads it: the method, a space, the path. For example "GET /paid/summary". */
    route: string;
    /** The Concordium account that is paid. */
    payTo: string;
    /** The price in micro CCD. A bigint, so no price is ever rounded. */
    priceMicroCcd: bigint;
    description: string;
}

/** Middleware that asks for payment in CCD on the given routes and settles it through the facilitator. */
export function paid(routes: PaidRoute[], facilitator: FacilitatorClient): MiddlewareHandler {
    const config = Object.fromEntries(
        routes.map((entry) => [
            entry.route,
            {
                accepts: { scheme: 'exact', network: NETWORK, payTo: entry.payTo, price: { amount: entry.priceMicroCcd.toString(), asset: 'CCD' } },
                description: entry.description,
                mimeType: 'application/json',
            },
        ])
    );
    return paymentMiddleware(config, new x402ResourceServer(facilitator).register(NETWORK, new SellerScheme()));
}

// ── Being paid: a price on calls to a persona ────────────────────────
//
// An owner can put a price on calls to their persona. The price and the account to pay are the owner's, kept by
// the API, and differ from persona to persona. The x402 middleware takes one fixed price for a route, so one
// middleware is made for each price that is actually asked for, and kept.

/** What one call to a persona costs, and the Concordium account that is paid: the persona's owner. */
export interface CallPrice {
    microCcd: bigint;
    payTo: string;
}

/** How long a price is trusted before the API is asked again. An owner's change takes effect within this. */
const PRICE_KEPT_MS = 30_000;
/** Paywalls kept at once. Each stands for one owner and one price, so this is far above what one gateway sees. */
const PAYWALLS_KEPT = 500;

/** The price of a call to each persona, read from the API and remembered for a short while. */
export class CallPrices {
    private readonly known = new Map<string, { at: number; price: CallPrice | null }>();

    constructor(
        private readonly ask: (userId: string) => Promise<CallPrice | null>,
        private readonly now: () => number = Date.now
    ) {}

    /** The price, or null when calls to this persona are free. Throws when the API cannot say. */
    async of(userId: string): Promise<CallPrice | null> {
        const kept = this.known.get(userId);
        if (kept !== undefined && this.now() - kept.at < PRICE_KEPT_MS) return kept.price;
        const price = await this.ask(userId);
        this.known.set(userId, { at: this.now(), price });
        return price;
    }
}

/** The middleware that asks for one price on one route. Made on first use, then reused. */
export class Paywalls {
    private readonly made = new Map<string, MiddlewareHandler>();

    constructor(
        private readonly facilitator: FacilitatorClient,
        /** As the x402 middleware reads it, for example "POST /api/persona/:userId/a2a/v1". */
        private readonly route: string,
        private readonly description: string
    ) {}

    for(price: CallPrice): MiddlewareHandler {
        const key = `${price.payTo} ${price.microCcd}`;
        const kept = this.made.get(key);
        if (kept !== undefined) return kept;
        // The oldest goes first. A Map keeps the order its keys were added in.
        if (this.made.size >= PAYWALLS_KEPT) {
            const oldest = this.made.keys().next();
            if (oldest.done !== true) this.made.delete(oldest.value);
        }
        const paywall = paid([{ route: this.route, payTo: price.payTo, priceMicroCcd: price.microCcd, description: this.description }], this.facilitator);
        this.made.set(key, paywall);
        return paywall;
    }
}

/**
 * What a settled payment left on a response: the transfer on Concordium. Null when nothing was settled, or when
 * the header is not one this code can read.
 */
export function settlementOf(response: Response): { transaction: string } | null {
    const header = response.headers.get('payment-response');
    if (header === null) return null;
    try {
        const settled: unknown = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
        if (typeof settled !== 'object' || settled === null || !('success' in settled) || settled.success !== true) return null;
        return 'transaction' in settled && typeof settled.transaction === 'string' ? { transaction: settled.transaction } : null;
    } catch {
        // Not base64 JSON. The caller got the header as it is; this side just cannot name the transfer.
        return null;
    }
}
