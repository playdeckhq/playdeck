
import { AccountAddress, buildAccountSigner, parseWallet } from '@concordium/web-sdk';
import { Cbor, CborAccountAddress, CborMemo, TokenAmount } from '@concordium/web-sdk/plt';
import { CONCORDIUM_TESTNET_CAIP2, getConcordiumGrpcUrl, parseGrpcUrl, toConcordiumFacilitatorSigner } from '@x402/concordium';
import { ExactConcordiumScheme as FacilitatorScheme } from '@x402/concordium/exact/facilitator';
import { ExactConcordiumScheme as SellerScheme } from '@x402/concordium/exact/server';
import { x402Facilitator } from '@x402/core/facilitator';
import type { PaymentPayload } from '@x402/core/types';
import { x402ResourceServer, type FacilitatorClient } from '@x402/core/server';
import { paymentMiddleware } from '@x402/hono';
import type { MiddlewareHandler } from 'hono';
import { canonicalAccount } from './concordium';
import { walletExport } from './settings';
import { ConcordiumTokens, DECIMALS, notListed, unitOf, type TokenReader, type Unit } from './tokens';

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
export async function sponsoredFacilitator(
    exportFile: string,
    policy?: SpendPolicy,
    tokens: TokenReader = new ConcordiumTokens()
): Promise<{ client: FacilitatorClient; sponsor: string }> {
    const text = await walletExport(exportFile);
    const parsed = JSON.parse(text) as { environment?: string; value?: { address?: string } };
    if (parsed.environment !== 'testnet' || typeof parsed.value?.address !== 'string') {
        throw new Error('the wallet export for sponsoring fees is not a testnet account');
    }
    const sponsor = parsed.value.address;
    const [host, port] = parseGrpcUrl(getConcordiumGrpcUrl(NETWORK));
    const signer = toConcordiumFacilitatorSigner(sponsor, buildAccountSigner(parseWallet(text)), { host, port, useTls: true, network: NETWORK });
    const facilitator = new x402Facilitator().register(NETWORK, new FacilitatorScheme({ signer }));
    // The seller's side talks to a facilitator through this small interface. Here the calls stay in process.
    const client: FacilitatorClient = {
        verify: (payload, requirements) => facilitator.verify(payload, requirements),
        settle: (payload, requirements) => facilitator.settle(payload, requirements),
        getSupported: async () => facilitator.getSupported() as Awaited<ReturnType<FacilitatorClient['getSupported']>>,
    };
    const listed = withAllowList(withoutOwnPayments(client, sponsor), tokens);
    return { sponsor, client: policy === undefined ? listed : withSpendPolicy(listed, policy) };
}

/** One price in one unit: micro CCD for CCD, the token's smallest unit for a PLT. A bigint, so nothing is rounded. */
export interface PriceAmount {
    unit: Unit;
    amount: bigint;
}

export interface PaidRoute {
    /** As the x402 middleware reads it: the method, a space, the path. For example "GET /paid/summary". */
    route: string;
    /** The Concordium account that is paid. */
    payTo: string;
    /** What the owner accepts, one entry per unit. The 402 offers each, and the buyer pays one. */
    prices: PriceAmount[];
    description: string;
    /**
     * The seller's badge in Concordium's Agent Registry, sent as `extra.agentBadge` so a buyer can check `payTo`
     * against the agent's registered agentWallet on chain instead of trusting this answer.
     */
    agentBadge?: string;
}

/** Middleware that asks for payment in CCD or a PLT on the given routes and settles it through the facilitator. */
export function paid(routes: PaidRoute[], facilitator: FacilitatorClient): MiddlewareHandler {
    const config = Object.fromEntries(
        routes.map((entry) => [
            entry.route,
            {
                // x402's asset is "CCD" or the PLT's token id (scheme_exact_concordium.md); the amount is in its smallest unit.
                accepts: entry.prices.map((price) => ({
                    scheme: 'exact',
                    network: NETWORK,
                    payTo: entry.payTo,
                    price: { amount: price.amount.toString(), asset: price.unit },
                    ...(entry.agentBadge === undefined ? {} : { extra: { agentBadge: entry.agentBadge } }),
                })),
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

/** What one call to a persona costs, and the Concordium account that is paid: the persona's agentWallet on chain. */
export interface CallPrice {
    /** At least one: CCD, EUDemo or both, as the owner chose. */
    amounts: PriceAmount[];
    payTo: string;
    /** The persona's badge, named in the 402 so the buyer can look the wallet up on Concordium. */
    badge?: string;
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
        const key = `${price.payTo} ${price.amounts.map((entry) => `${entry.amount}${entry.unit}`).join(',')} ${price.badge ?? ''}`;
        const kept = this.made.get(key);
        if (kept !== undefined) return kept;
        // The oldest goes first. A Map keeps the order its keys were added in.
        if (this.made.size >= PAYWALLS_KEPT) {
            const oldest = this.made.keys().next();
            if (oldest.done !== true) this.made.delete(oldest.value);
        }
        const route: PaidRoute = { route: this.route, payTo: price.payTo, prices: price.amounts, description: this.description };
        const paywall = paid([price.badge === undefined ? route : { ...route, agentBadge: price.badge }], this.facilitator);
        this.made.set(key, paywall);
        return paywall;
    }
}

// Matches a whole number written in digits, as the API writes an amount.
const WHOLE = /^[0-9]{1,20}$/;

/**
 * A price as the persona API answers it: `prices` lists each unit the owner accepts ({asset, amount} with the
 * amount in digits); `micro_ccd` alone is the older CCD-only form. Null when calls are free. Throws on anything
 * else, so a garbled answer never reads as "free".
 */
export function callPriceFrom(said: unknown): CallPrice | null {
    if (!isRecord(said)) throw new Error('the API answered something that is not a price');
    const listed = Array.isArray(said.prices) ? said.prices : said.micro_ccd === null || said.micro_ccd === undefined ? [] : [{ asset: 'CCD', amount: said.micro_ccd }];
    if (listed.length === 0) return null;
    const amounts: PriceAmount[] = [];
    for (const entry of listed) {
        const unit = isRecord(entry) && typeof entry.asset === 'string' ? unitOf(entry.asset) : null;
        if (unit === null || !isRecord(entry) || typeof entry.amount !== 'string' || !WHOLE.test(entry.amount) || BigInt(entry.amount) === 0n) {
            throw new Error('the API answered a price in a unit or amount this gateway does not take');
        }
        if (!amounts.some((known) => known.unit === unit)) amounts.push({ unit, amount: BigInt(entry.amount) });
    }
    if (typeof said.pay_to !== 'string' || said.pay_to === '') throw new Error('the API answered a price with nobody to pay');
    return typeof said.badge === 'string' ? { amounts, payTo: said.pay_to, badge: said.badge } : { amounts, payTo: said.pay_to };
}

/**
 * Which of the price's units a request paid in, read from its x402 payment header. Null when the header is missing
 * or names a unit the price does not list.
 */
export function paidIn(request: Request, price: CallPrice): PriceAmount | null {
    const header = request.headers.get('payment-signature') ?? request.headers.get('x-payment');
    if (header === null) return null;
    try {
        const payment: unknown = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
        const asset = isRecord(payment) && isRecord(payment.accepted) && typeof payment.accepted.asset === 'string' ? payment.accepted.asset : undefined;
        const unit = unitOf(asset);
        return price.amounts.find((entry) => entry.unit === unit) ?? null;
    } catch {
        // Not base64 JSON: the middleware refused such a payment before it got here, so there is nothing to name.
        return null;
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

// ── Spending inside limits: what the sponsor will co-sign ────────────
//
// The x402 Concordium facilitator checks a transfer's payee, amount and expiry, but has no hook for a budget. A
// Playdeck persona pays from its own account, signed in the vault only for a spend its owner approved, with the
// approval's receipt hash in the memo. Before this facilitator adds its signature as sponsor it asks the persona API
// whether such a spend is being paid right now: same payer, payee, amount and asset. Without that answer it does not
// co-sign. The persona could still pay its own fee and go round the sponsor, so this is one of two locks; the vault,
// which will not sign an unapproved spend, is the other.

/** The transfer a facilitator is asked to sponsor, as far as a spending limit cares. */
export interface SpendTerms {
    payer: string;
    payee: string;
    /** Micro CCD for CCD, the token's smallest unit for a PLT. */
    amount: bigint;
    asset: string;
    /** The receipt hash a Playdeck memo carries, or null when the transfer has no such memo. */
    receiptHash: string | null;
}

export type SpendPolicy = (terms: SpendTerms) => Promise<{ allowed: boolean; reason: string }>;

// Matches the memo text the vault writes: "playdeck receipt " and a SHA-256 in lower-case hex.
const PLAYDECK_MEMO = /^playdeck receipt ([0-9a-f]{64})$/;
// Matches a memo as a transaction's JSON carries it: hex, a two-byte length first.
const MEMO_HEX = /^(?:[0-9a-f]{2})+$/;
/** CBOR's major type 3 (text string): a length below 24 sits in the first byte, up to 255 in one byte after 0x78. */
const CBOR_TEXT = 0x60;
const CBOR_TEXT_ONE_BYTE_LENGTH = 0x78;
const CBOR_INLINE_LENGTH_LIMIT = 24;

/** The memo the vault puts on a persona's payment, as CBOR text, so explorers and wallets show it as words. */
export function playdeckMemo(receiptHash: string): Uint8Array {
    const text = new TextEncoder().encode(`playdeck receipt ${receiptHash}`);
    const head = text.length < CBOR_INLINE_LENGTH_LIMIT ? [CBOR_TEXT + text.length] : [CBOR_TEXT_ONE_BYTE_LENGTH, text.length];
    return Uint8Array.from([...head, ...text]);
}

/** The receipt hash in a transfer's memo, given as the transaction JSON writes a memo. Null for any other memo. */
export function receiptHashInMemo(memoHex: unknown): string | null {
    if (typeof memoHex !== 'string' || !MEMO_HEX.test(memoHex)) return null;
    const bytes = Buffer.from(memoHex, 'hex');
    if (bytes.length < 3 || bytes.readUInt16BE(0) !== bytes.length - 2) return null;
    return receiptHashInCbor(bytes.subarray(2));
}

/** The receipt hash in a memo's CBOR text. Null for any other memo. */
function receiptHashInCbor(cbor: Buffer): string | null {
    if (cbor.length < 1) return null;
    const head = cbor.readUInt8(0);
    let text: Buffer;
    if (head === CBOR_TEXT_ONE_BYTE_LENGTH && cbor.length >= 2 && cbor.length === cbor.readUInt8(1) + 2) text = cbor.subarray(2);
    else if (head >= CBOR_TEXT && head < CBOR_TEXT + CBOR_INLINE_LENGTH_LIMIT && cbor.length === head - CBOR_TEXT + 1) text = cbor.subarray(1);
    else return null;
    return PLAYDECK_MEMO.exec(text.toString('utf8'))?.[1] ?? null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** What a payment asks the sponsor to co-sign, read from its signed transaction. Null when it cannot be read. */
export function spendTermsOf(payload: PaymentPayload): SpendTerms | null {
    const signed = isRecord(payload.payload) ? payload.payload.signedTransaction : undefined;
    if (!isRecord(signed) || !isRecord(signed.header) || !isRecord(signed.payload)) return null;
    const { header, payload: body } = signed;
    if (typeof header.sender !== 'string') return null;
    if (body.type === 'transfer' || body.type === 'transferWithMemo') {
        if (typeof body.toAddress !== 'string' || (typeof body.amount !== 'string' && typeof body.amount !== 'number')) return null;
        let amount: bigint;
        try {
            amount = BigInt(body.amount);
        } catch {
            // Not a whole number: nothing a facilitator would settle, and nothing a policy can weigh.
            return null;
        }
        return { payer: header.sender, payee: body.toAddress, amount, asset: 'CCD', receiptHash: receiptHashInMemo(body.memo) };
    }
    if (body.type === 'tokenUpdate') return tokenTermsOf(header.sender, body);
    return null;
}

/**
 * A PLT transfer's terms, read from its CBOR operations: exactly one transfer, of a unit this build knows, in that
 * unit's own decimals. Anything else is null: the policy weighs nothing it cannot read, and does not co-sign it.
 */
function tokenTermsOf(payer: string, body: Record<string, unknown>): SpendTerms | null {
    const unit = typeof body.tokenId === 'string' ? unitOf(body.tokenId) : null;
    if (unit === null || unit === 'CCD' || typeof body.operations !== 'string') return null;
    let operations: unknown;
    try {
        operations = Cbor.decode(Cbor.fromJSON(body.operations), 'TokenOperation[]');
    } catch {
        // Not CBOR, or not token operations: unreadable, so not co-signed.
        return null;
    }
    const only: unknown = Array.isArray(operations) && operations.length === 1 ? operations[0] : null;
    const transfer = isRecord(only) && isRecord(only.transfer) ? only.transfer : null;
    if (transfer === null) return null;
    const { amount, recipient, memo } = transfer;
    if (!TokenAmount.instanceOf(amount) || !CborAccountAddress.instanceOf(recipient) || amount.decimals !== DECIMALS[unit]) return null;
    const memoBytes = memo === undefined ? null : CborMemo.instanceOf(memo) ? memo.content : memo instanceof Uint8Array ? memo : undefined;
    if (memoBytes === undefined) return null;
    return { payer, payee: recipient.address.toString(), amount: amount.value, asset: unit, receiptHash: memoBytes === null ? null : receiptHashInCbor(Buffer.from(memoBytes)) };
}

/** A facilitator that asks `policy` before it verifies or settles anything, and refuses what the policy refuses. */
export function withSpendPolicy(client: FacilitatorClient, policy: SpendPolicy): FacilitatorClient {
    const judge = async (payload: PaymentPayload): Promise<{ allowed: boolean; reason: string; payer: string }> => {
        const terms = spendTermsOf(payload);
        if (terms === null) return { allowed: false, reason: 'unreadable_transfer', payer: '' };
        try {
            return { ...(await policy(terms)), payer: terms.payer };
        } catch (cause) {
            // No answer is not a yes: a sponsor that cannot ask does not co-sign.
            return { allowed: false, reason: `policy_unavailable: ${cause instanceof Error ? cause.message : String(cause)}`, payer: terms.payer };
        }
    };
    return {
        verify: async (payload, requirements) => {
            const verdict = await judge(payload);
            if (!verdict.allowed) return { isValid: false, invalidReason: `spend_not_approved: ${verdict.reason}`, payer: verdict.payer };
            return client.verify(payload, requirements);
        },
        settle: async (payload, requirements) => {
            // Asked again at settling: the spend may have been used or revoked since the verify.
            const verdict = await judge(payload);
            if (!verdict.allowed) {
                return { success: false, errorReason: 'spend_not_approved', errorMessage: verdict.reason, transaction: '', network: requirements.network, payer: verdict.payer };
            }
            return client.settle(payload, requirements);
        },
        getSupported: () => client.getSupported(),
    };
}

/**
 * A facilitator that never co-signs a payment from its own account, under any alias of it. The sponsor's signature
 * on a transaction whose sender is the sponsor would be all the chain needs to move the sponsor's own funds.
 */
export function withoutOwnPayments(client: FacilitatorClient, sponsor: string): FacilitatorClient {
    const self = canonicalAccount(AccountAddress.fromBase58(sponsor));
    const ownPayment = (payload: PaymentPayload): { own: boolean; payer: string } => {
        const terms = spendTermsOf(payload);
        // A payer that cannot be read cannot be told apart from the sponsor: not co-signed.
        if (terms === null) return { own: true, payer: '' };
        try {
            return { own: canonicalAccount(AccountAddress.fromBase58(terms.payer)) === self, payer: terms.payer };
        } catch {
            // Not an account address at all; the chain would refuse it, and so does this.
            return { own: true, payer: terms.payer };
        }
    };
    return {
        verify: async (payload, requirements) => {
            const { own, payer } = ownPayment(payload);
            return own ? { isValid: false, invalidReason: 'sponsor_cannot_pay', payer } : client.verify(payload, requirements);
        },
        settle: async (payload, requirements) => {
            const { own, payer } = ownPayment(payload);
            if (!own) return client.settle(payload, requirements);
            return { success: false, errorReason: 'sponsor_cannot_pay', errorMessage: 'the fee sponsor does not pay from its own account', transaction: '', network: requirements.network, payer };
        },
        getSupported: () => client.getSupported(),
    };
}

/**
 * A facilitator that, for a PLT with an allow list, co-signs only when both payer and payee are on it. The chain
 * would refuse the transfer otherwise; this says why before anything is sent.
 */
export function withAllowList(client: FacilitatorClient, tokens: TokenReader): FacilitatorClient {
    const unlisted = async (payload: PaymentPayload, asset: string, payTo: string): Promise<string | null> => {
        const unit = unitOf(asset);
        if (unit === 'CCD') return null;
        const terms = spendTermsOf(payload);
        if (unit === null || terms === null) return 'unreadable_transfer';
        try {
            for (const account of [terms.payer, payTo]) if (!(await tokens.listed(account, unit))) return `not_on_allow_list: ${notListed(account, unit)}`;
        } catch (cause) {
            // No answer is not a yes: without the node, a transfer the chain may refuse is not co-signed.
            return `allow_list_unavailable: ${cause instanceof Error ? cause.message : String(cause)}`;
        }
        return null;
    };
    return {
        verify: async (payload, requirements) => {
            const problem = await unlisted(payload, requirements.asset, requirements.payTo);
            return problem === null ? client.verify(payload, requirements) : { isValid: false, invalidReason: problem, payer: spendTermsOf(payload)?.payer ?? '' };
        },
        settle: async (payload, requirements) => {
            const problem = await unlisted(payload, requirements.asset, requirements.payTo);
            if (problem === null) return client.settle(payload, requirements);
            return { success: false, errorReason: 'not_on_allow_list', errorMessage: problem, transaction: '', network: requirements.network, payer: spendTermsOf(payload)?.payer ?? '' };
        },
        getSupported: () => client.getSupported(),
    };
}

/** How long the persona API has to answer a spend check. A payment is waiting on it. */
const SPEND_CHECK_TIMEOUT_MS = 10_000;

/** The persona API's answer to "may this transfer go", asked with the gate key. */
export function apiSpendPolicy(upstream: string, gateKey: string, send: typeof fetch = fetch): SpendPolicy {
    return async (terms) => {
        const answer = await send(new URL('/api/budgets/spend-check', upstream), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Gate-Key': gateKey },
            body: JSON.stringify({ payer: terms.payer, payee: terms.payee, amount: terms.amount.toString(), asset: terms.asset, memo_hash: terms.receiptHash }),
            signal: AbortSignal.timeout(SPEND_CHECK_TIMEOUT_MS),
        });
        if (!answer.ok) throw new Error(`the persona API answered ${answer.status}`);
        const verdict: unknown = await answer.json();
        if (!isRecord(verdict) || typeof verdict.allowed !== 'boolean') throw new Error('the persona API gave no verdict');
        return { allowed: verdict.allowed, reason: typeof verdict.reason === 'string' ? verdict.reason : '' };
    };
}
