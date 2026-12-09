// Moves a little testnet CCD from one made-up market seller's account to another's, for when the testnet faucet is
// down. Both accounts are ones `testnet-seller-accounts.mjs` made; nothing else can be named. Testnet only.
//
// Run: node testnet-seller-fund.mjs <from> <to> <whole CCD, at most 200>
// Prints the transaction hash and the new balance. Nothing secret is printed.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    AccountAddress,
    AccountTransactionType,
    CcdAmount,
    TransactionExpiry,
    buildAccountSigner,
    parseWallet,
    signTransaction,
} from '@concordium/web-sdk';

import { client } from './lib/concordium.mjs';

const SELLERS = new Set(['nora', 'felix', 'ivy']);
// Enough for many registry calls; the cap keeps a typo from emptying an account.
const MAX_CCD = 200n;
const MICRO_CCD_PER_CCD = 1_000_000n;
const TRANSACTION_LIFETIME_MS = 6 * 60 * 1000;

const [from, to, amountText] = process.argv.slice(2);
if (!SELLERS.has(from) || !SELLERS.has(to) || from === to || !/^[0-9]+$/.test(amountText ?? '')) {
    console.error('usage: node testnet-seller-fund.mjs <from> <to> <whole CCD>');
    process.exit(2);
}
const ccd = BigInt(amountText);
if (ccd < 1n || ccd > MAX_CCD) {
    console.error(`the amount is 1 to ${MAX_CCD} CCD`);
    process.exit(2);
}

const secretsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'infra', 'local', 'secrets');
const exportOf = (name) => readFileSync(join(secretsDir, `testnet-seller-${name}.export`), 'utf8');
const senderExport = exportOf(from);
const parsed = JSON.parse(senderExport);
if (parsed.environment !== 'testnet') throw new Error('the sending account is not a testnet account');
const sender = AccountAddress.fromBase58(parsed.value.address);
// The receiver's address comes from its wallet file, since its export is written only once it holds CCD.
const receiverWallet = JSON.parse(readFileSync(join(secretsDir, `testnet-seller-${to}-wallet.json`), 'utf8'));
const receiverAccount = receiverWallet.accounts?.find((account) => account.role === 'owner');
if (receiverAccount === undefined) throw new Error(`the ${to} wallet holds no account yet`);
const receiver = AccountAddress.fromBase58(receiverAccount.address);

const { nonce } = await client.getNextAccountNonce(sender);
const transaction = {
    header: { sender, nonce, expiry: TransactionExpiry.fromDate(new Date(Date.now() + TRANSACTION_LIFETIME_MS)) },
    payload: { amount: CcdAmount.fromMicroCcd(ccd * MICRO_CCD_PER_CCD), toAddress: receiver },
    type: AccountTransactionType.Transfer,
};
const signature = await signTransaction(transaction, buildAccountSigner(parseWallet(senderExport)));
const hash = await client.sendAccountTransaction(transaction, signature);
const outcome = await client.waitForTransactionFinalization(hash);
if (outcome.summary.type === 'accountTransaction' && outcome.summary.transactionType === 'failed') {
    throw new Error('the transfer was rejected');
}
const info = await client.getAccountInfo(receiver);
console.log(`sent ${ccd} CCD from ${from} to ${to} in ${String(hash)}; ${to} now holds ${info.accountAmount.microCcdAmount / MICRO_CCD_PER_CCD} CCD`);
