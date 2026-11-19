// Local development only: signs one contract call with a test key from a wallet export and sends it to Concordium
// TESTNET. The app's API runs this in place of a wallet, so a persona can be registered on a machine that has no
// wallet installed. In production the owner signs in their own wallet and this script is never used.
//
// Reads one JSON object from standard input:
//   { "export": "<path to a wallet export>", "built": <a contract call as the registry service builds it> }
// Writes one JSON object to standard output: { "ok": true, "hash", "sender" } or { "ok": false, "error" }.
// Nothing secret is printed.
import { readFileSync } from 'node:fs';

import { buildAccountSigner, parseWallet } from '@concordium/web-sdk';

import { send } from './lib/concordium.mjs';

// The Key Registry (CIS-8) and the Agent Registry (CIS-8004) on testnet. This key signs for nothing else, so a
// mistake or a tampered request cannot turn it into a general-purpose signer.
const REGISTRY_CONTRACTS = [12801, 12802];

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
    const built = request?.built;
    const wellFormed =
        typeof request?.export === 'string' &&
        Number.isInteger(built?.contract_address?.index) &&
        Number.isInteger(built?.contract_address?.subindex) &&
        typeof built?.receive_name === 'string' &&
        typeof built?.parameter_hex === 'string' &&
        Number.isInteger(built?.suggested_energy);
    if (!wellFormed) fail('expected { export, built: { contract_address, receive_name, parameter_hex, suggested_energy } }');
    if (!REGISTRY_CONTRACTS.includes(built.contract_address.index) || built.contract_address.subindex !== 0) {
        fail(`refusing to call contract <${built.contract_address.index},${built.contract_address.subindex}>: not a registry`);
    }
    return request;
}

const request = readRequest();
let wallet;
try {
    wallet = readFileSync(request.export, 'utf8');
} catch (cause) {
    fail(`cannot read the wallet export: ${cause.code ?? cause.message}`);
}
const parsed = JSON.parse(wallet);
if (parsed.environment !== 'testnet') fail('the wallet export is not a testnet account');

try {
    const sender = parsed.value.address;
    const hash = await send(request.built, sender, buildAccountSigner(parseWallet(wallet)));
    process.stdout.write(`${JSON.stringify({ ok: true, hash, sender })}\n`);
} catch (cause) {
    fail(cause instanceof Error ? cause.message : String(cause));
}
