// Local development only: fetches one address for a persona and, if the seller asks for payment the x402 way,
// pays it in CCD on Concordium TESTNET with a test key from a wallet export. The app's API runs this for a persona
// that buys from a paid agent service. In the product the persona's own wallet inside the vault does this.
//
// Reads one JSON object from standard input:
//   {
//     "export": "<path to a wallet export>",
//     "url": "<the address to fetch, with GET>",
//     "max_micro_ccd": "<the most one payment may cost, as a whole number of micro CCD>",
//     "proofs": [ { "<header>": "<value>", ... }, ... ]
//   }
// `proofs` are the persona's request signatures, made by the API with the persona's own key. Each request this
// script sends uses up one of them: a signature may be used only once, and paying means asking twice.
//
// Writes one JSON object to standard output:
//   { "ok": true, "status", "body", "price": { "amount", "asset", "payTo" } | null, "paid": { "transaction", "payer" } | null }
//   { "ok": false, "error" }
// Nothing secret is printed.
import { readFileSync } from 'node:fs';

import { AccountAddress, buildAccountSigner, parseWallet } from '@concordium/web-sdk';
import { CONCORDIUM_TESTNET_CAIP2 } from '@x402/concordium';
import { ExactConcordiumScheme } from '@x402/concordium/exact/client';
import { x402Client } from '@x402/core/client';
import { wrapFetchWithPayment } from '@x402/fetch';

// Whatever it is asked, this key never pays more than one CCD at a time. The caller's own limit is lower.
const HARD_CAP_MICRO_CCD = 1_000_000n;
// A reply longer than this is cut: what is bought here is an answer, not a download.
const MAX_BODY_CHARACTERS = 65_536;
const TIMEOUT_MS = 90_000;

// Matches a whole number written in digits, with no sign, point or exponent.
const WHOLE_NUMBER = /^[0-9]{1,18}$/;

function fail(message) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    process.exit(1);
}

function readRequest() {
    let request;
    try {
        request = JSON.parse(readFileSync(0, 'utf8'));
    } catch (cause) {
        fail(`standard input is not JSON: ${cause.message}`);
    }
    const wellFormed =
        typeof request?.export === 'string' &&
        typeof request?.url === 'string' &&
        typeof request?.max_micro_ccd === 'string' &&
        WHOLE_NUMBER.test(request.max_micro_ccd) &&
        Array.isArray(request?.proofs) &&
        request.proofs.every((proof) => proof !== null && typeof proof === 'object');
    if (!wellFormed) fail('expected { export, url, max_micro_ccd (digits), proofs: [ {header: value} ] }');

    let url;
    try {
        url = new URL(request.url);
    } catch {
        fail('the address to fetch is not a URL');
    }
    // A payment travels with the request. Outside this machine that is only done over HTTPS.
    const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) fail('a paid request goes over HTTPS');

    const cap = BigInt(request.max_micro_ccd);
    if (cap <= 0n || cap > HARD_CAP_MICRO_CCD) fail(`the limit must be between 1 and ${HARD_CAP_MICRO_CCD} micro CCD`);
    return { exportFile: request.export, url, cap, proofs: request.proofs };
}

/** What the seller asked for, read from the 402 it answered with. Null when that cannot be read. */
function priceOf(response) {
    const header = response.headers.get('payment-required');
    if (header === null) return null;
    try {
        const offer = JSON.parse(Buffer.from(header, 'base64').toString('utf8')).accepts?.[0];
        if (typeof offer?.amount !== 'string' || typeof offer?.asset !== 'string' || typeof offer?.payTo !== 'string') return null;
        return { amount: offer.amount, asset: offer.asset, payTo: offer.payTo };
    } catch {
        // Not the header this script knows how to read. The payment library reads it for itself.
        return null;
    }
}

const { exportFile, url, cap, proofs } = readRequest();

let wallet;
try {
    wallet = readFileSync(exportFile, 'utf8');
} catch (cause) {
    fail(`cannot read the wallet export: ${cause.code ?? cause.message}`);
}
const parsed = JSON.parse(wallet);
if (parsed.environment !== 'testnet') fail('the wallet export is not a testnet account');

let price = null;
let sent = 0;
/** Sends one request with the next unused proof on it, and notes the price when the seller names one. */
async function withProof(input, init) {
    const proof = proofs[sent];
    if (proof === undefined) throw new Error('no request signature left for another request');
    sent += 1;
    const request = new Request(input, init);
    for (const [name, value] of Object.entries(proof)) request.headers.set(name, String(value));
    const response = await fetch(request, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (response.status === 402) price = priceOf(response) ?? price;
    return response;
}

try {
    const buyer = { accountAddress: AccountAddress.fromBase58(parsed.value.address), signer: buildAccountSigner(parseWallet(wallet)) };
    const client = new x402Client()
        .register(CONCORDIUM_TESTNET_CAIP2, new ExactConcordiumScheme(buyer))
        // The limit is enforced by the payment library before anything is signed: CCD only, never above the cap.
        .setSpendControls({ allowedAssets: [{ network: CONCORDIUM_TESTNET_CAIP2, asset: 'CCD', maxAmountPerPayment: cap.toString() }] });

    const response = await wrapFetchWithPayment(withProof, client)(url);
    const body = (await response.text()).slice(0, MAX_BODY_CHARACTERS);
    const settled = response.headers.get('payment-response');
    let paid = null;
    if (settled !== null) {
        const receipt = JSON.parse(Buffer.from(settled, 'base64').toString('utf8'));
        if (receipt.success === true) paid = { transaction: receipt.transaction, payer: receipt.payer };
    }
    process.stdout.write(`${JSON.stringify({ ok: true, status: response.status, body, price, paid })}\n`);
} catch (cause) {
    // The library's own words say why nothing was paid: over the limit, wrong asset, seller unreachable.
    process.stdout.write(`${JSON.stringify({ ok: false, error: String(cause?.message ?? cause).slice(0, 400), price })}\n`);
    process.exit(1);
}
