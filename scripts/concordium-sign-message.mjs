// Local development only: signs a sign-in message with a test key from a wallet export, the way a Concordium wallet
// does when a site asks it to. The app's API runs this in place of a wallet, so signing in with a wallet can be
// tried on a machine that has no wallet installed. Nothing is sent to the chain.
//
// Reads one JSON object from standard input: { "export": "<path to a wallet export>", "message": "<the message>" }
// Writes one JSON object to standard output: { "ok": true, "account", "signature" } or { "ok": false, "error" }.
// Nothing secret is printed.
import { readFileSync } from 'node:fs';

import { AccountAddress, buildAccountSigner, parseWallet, signMessage } from '@concordium/web-sdk';

// How every sign-in message starts (services/api/agent/concordium/wallet_signin.py writes them). This key signs
// those and nothing else, so a mistake or a tampered request cannot have it sign words meant for another use.
const FIRST_LINE = 'Playdeck wants you to sign in with your Concordium account:';

function fail(message) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    process.exit(1);
}

let request;
try {
    request = JSON.parse(readFileSync(0, 'utf8'));
} catch (cause) {
    fail(`standard input is not JSON: ${cause.message}`);
}
if (typeof request?.export !== 'string' || typeof request?.message !== 'string') fail('expected { export, message }');
if (!request.message.startsWith(`${FIRST_LINE}\n`)) fail('refusing to sign: not a sign-in message');

let wallet;
try {
    wallet = readFileSync(request.export, 'utf8');
} catch (cause) {
    fail(`cannot read the wallet export: ${cause.code ?? cause.message}`);
}
const parsed = JSON.parse(wallet);
if (parsed.environment !== 'testnet') fail('the wallet export is not a testnet account');

try {
    const account = parsed.value.address;
    const signature = await signMessage(AccountAddress.fromBase58(account), request.message, buildAccountSigner(parseWallet(wallet)));
    process.stdout.write(`${JSON.stringify({ ok: true, account, signature })}\n`);
} catch (cause) {
    fail(cause instanceof Error ? cause.message : String(cause));
}
