// Being paid, seen from the caller's side. One agent calls a persona whose owner has put a price on calls:
//
//   1. signed, no payment     the gateway answers 402 and names the price and the owner's account
//   2. signed, with payment   the call reaches the persona, and the transfer is on Concordium testnet
//
// The caller is the demo agent, number 1258. It pays from a second test account (the gate operator's), so the
// money visibly moves between two accounts, and the gateway's sponsor carries the network fee. Set a price
// first, in the app under Settings, "Verified owner". With no price the first call already gets through.
//
//   pnpm --filter @playdeck/gateway demo-pay <user id of the persona to call> [gateway address]
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { AccountAddress, buildAccountSigner, parseWallet } from '@concordium/web-sdk';
import { BADGE_HEADER, signEthereumRequest } from '@linkgate/core';
import { ExactConcordiumScheme } from '@x402/concordium/exact/client';
import { x402Client } from '@x402/core/client';
import { wrapFetchWithPayment } from '@x402/fetch';
import { privateKeyToAccount } from 'viem/accounts';

import { MICRO_CCD_PER_CCD, NETWORK, settlementOf } from '../src/pay';

const BASE_SEPOLIA = 84532;
// The most this caller pays for one call: 0.05 CCD. A higher price is refused before anything is signed.
const MOST_PAID_MICRO_CCD = 50_000n;

const [userId, gateway = 'http://127.0.0.1:8010'] = process.argv.slice(2);
if (userId === undefined) {
    console.error('usage: pnpm --filter @playdeck/gateway demo-pay <user id> [gateway address]');
    process.exit(2);
}

const secrets = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'infra', 'local', 'secrets');
const persona = JSON.parse(readFileSync(join(secrets, 'testnet-persona.json'), 'utf8')) as { privateKey: `0x${string}` };
const agent = JSON.parse(readFileSync(join(secrets, 'testnet-agent.json'), 'utf8')) as { badge: string; tokenId: string };
const wallet = readFileSync(join(secrets, 'testnet-gate.export'), 'utf8');
const exported = JSON.parse(wallet) as { environment?: string; value: { address: string } };
if (exported.environment !== 'testnet') {
    console.error('the paying account is not a testnet account');
    process.exit(2);
}

const own = privateKeyToAccount(persona.privateKey);
const payer = exported.value.address;
const url = `${gateway}/api/persona/${userId}/a2a/v1`;
// A question any agent may ask: the state of a task. The task does not exist, so a persona that is reached
// answers "not found". That answer is the proof the call got through.
const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tasks/get', params: { id: '00000000-0000-4000-8000-000000000000' } });

/** Micro CCD as CCD, with no trailing zeros: 20000 -> "0.02". */
function ccd(microCcd: bigint): string {
    // The pattern matches the zeros at the end of the six decimal places, which say nothing.
    const fraction = (microCcd % MICRO_CCD_PER_CCD).toString().padStart(6, '0').replace(/0+$/, '');
    return fraction === '' ? (microCcd / MICRO_CCD_PER_CCD).toString() : `${microCcd / MICRO_CCD_PER_CCD}.${fraction}`;
}

let step = 0;
/** Signs each request with the agent's key before it leaves. A signature is good once, and paying means asking twice. */
const signed: typeof fetch = async (input, init) => {
    const response = await fetch(await signEthereumRequest(new Request(input, init), own, BASE_SEPOLIA));
    step += 1;
    if (response.status === 402) {
        const header = response.headers.get('payment-required');
        const offer = header === null ? undefined : (JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as { accepts?: { amount?: string; asset?: string; payTo?: string }[] }).accepts?.[0];
        const asked = offer?.amount === undefined ? 'a price this script cannot read' : `${ccd(BigInt(offer.amount))} ${offer.asset}, to ${offer.payTo}`;
        console.log(`${step}. signed by agent ${agent.tokenId}, no payment\n   402  asked to pay first  ${asked}`);
    }
    return response;
};

const client = new x402Client()
    .register(NETWORK, new ExactConcordiumScheme({ accountAddress: AccountAddress.fromBase58(payer), signer: buildAccountSigner(parseWallet(wallet)) }))
    // Enforced before anything is signed: CCD only, and never above the limit.
    .setSpendControls({ allowedAssets: [{ network: NETWORK, asset: 'CCD', maxAmountPerPayment: MOST_PAID_MICRO_CCD.toString() }] });

console.log(`calling ${url}\npaying from ${payer}, at most ${ccd(MOST_PAID_MICRO_CCD)} CCD\n`);
let response: Response;
try {
    response = await wrapFetchWithPayment(signed, client)(url, { method: 'POST', headers: { 'Content-Type': 'application/json', [BADGE_HEADER]: agent.badge }, body });
} catch (cause) {
    // The payment library says in its own words why nothing was paid: over the limit, wrong asset, no funds.
    console.error(`nothing was paid: ${cause instanceof Error ? cause.message : String(cause)}`);
    process.exit(1);
}

const text = await response.text();
const settled = settlementOf(response);
const verdict = response.status === 200 ? 'reached the persona' : 'did not get through';
console.log(`${step}. signed by agent ${agent.tokenId}${settled === null ? '' : ', with payment'}\n   ${response.status}  ${verdict}  ${text.slice(0, 140)}`);
if (settled !== null) {
    console.log(`\npaid in transaction ${settled.transaction}\nhttps://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=${settled.transaction}`);
} else if (response.status === 200) {
    console.log('\nnothing was paid: this persona has no price on its calls');
}
