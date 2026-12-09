// Plays the wallet's part for one made-up market seller on Concordium TESTNET, as `testnet-owner-proof.mjs` does for
// the test owner: answers one owner-proof request with a real zero-knowledge presentation, made from the seller's
// test identity that `testnet-seller-accounts.mjs` created. The identity belongs to no real person.
//
// Run: node testnet-seller-proof.mjs <nora|felix|ivy>
// Reads one JSON object from standard input: { "request": <the request the API returned, already anchored> }
// Writes one JSON object to standard output: { "ok": true, "account", "presentation" } or { "ok": false, "error" }.
// Nothing secret is printed: the presentation holds statements and proofs, never an attribute's value.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    AttributesKeys,
    ConcordiumGRPCWebClient,
    ConcordiumHdWallet,
    CredentialRegistrationId,
    VerifiablePresentationV1,
    VerificationRequestV1,
} from '@concordium/web-sdk';

const NETWORK = 'Testnet';
const NODE_URL = 'https://grpc.testnet.concordium.com';
const NODE_PORT = 20000;
// A seller's one account is kept under this role by `testnet-seller-accounts.mjs`.
const OWNER_ROLE = 'owner';
const SELLERS = new Set(['nora', 'felix', 'ivy']);
// The only attributes an owner proof may be about (services/api/agent/concordium/owner_proof.py: adult, EU
// resident, EU national). A request about anything else is refused, so this identity never proves more.
const ALLOWED_ATTRIBUTES = new Set(['dob', 'countryOfResidence', 'nationality']);

function fail(message) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    process.exit(1);
}

let input;
try {
    input = JSON.parse(readFileSync(0, 'utf8'));
} catch (cause) {
    fail(`standard input is not JSON: ${cause.message}`);
}
if (typeof input?.request !== 'object' || input.request === null) fail('expected { request }');

const seller = process.argv[2];
if (!SELLERS.has(seller)) fail(`name one seller: ${[...SELLERS].join(', ')}`);
const secrets = join(dirname(fileURLToPath(import.meta.url)), '..', 'infra', 'local', 'secrets', `testnet-seller-${seller}-wallet.json`);
let state;
try {
    state = JSON.parse(readFileSync(secrets, 'utf8'));
} catch (cause) {
    fail(`the test wallet could not be read (run testnet-seller-accounts.mjs first): ${cause.message}`);
}
const owner = state.accounts?.find((account) => account.role === OWNER_ROLE);
const held = state.identityObject?.attributeList?.chosenAttributes;
// The file writes the network in lower case; the SDK names it with a capital.
if (state.network !== NETWORK.toLowerCase() || owner === undefined || typeof held !== 'object' || held === null) {
    fail('the test wallet holds no testnet owner account with an identity');
}

try {
    const request = VerificationRequestV1.fromJSON(input.request);
    const statements = request.subjectClaims.flatMap((claim) => claim.statements);
    const asked = [...new Set(statements.map((statement) => statement.attributeTag))];
    const refused = asked.filter((tag) => !ALLOWED_ATTRIBUTES.has(tag) || typeof held[tag] !== 'string');
    if (asked.length === 0 || refused.length > 0) fail(`the request asks about ${refused.join(', ') || 'nothing'}; only an owner proof is answered`);

    const wallet = ConcordiumHdWallet.fromSeedPhrase(state.seedPhrase, NETWORK);
    const values = {};
    const randomness = {};
    for (const tag of asked) {
        values[tag] = held[tag];
        randomness[tag] = wallet
            .getAttributeCommitmentRandomness(state.identityProvider, state.identityIndex, owner.credNumber, AttributesKeys[tag])
            .toString('hex');
    }

    const grpc = new ConcordiumGRPCWebClient(NODE_URL, NODE_PORT);
    const credId = CredentialRegistrationId.fromHexString(owner.credId);
    const presentation = await VerifiablePresentationV1.createFromAnchor(
        grpc,
        request,
        [
            VerifiablePresentationV1.createAccountClaims(
                NETWORK,
                credId,
                state.identityProvider,
                // Nothing is revealed: every statement is answered by a proof, as the wallet does when no value is asked for.
                VerifiablePresentationV1.noRevealRequestedStatements(statements)
            ),
        ],
        [{ type: 'account', issuer: state.identityProvider, values, randomness }],
        []
    );
    const answer = JSON.parse(JSON.stringify(presentation));
    // The answer is about to leave this machine. It must hold proofs only, so a birth date that slipped in stops it
    // here. Country codes are not checked this way: the request's own list of EU countries names the holder's country.
    if (typeof held.dob === 'string' && JSON.stringify(answer).includes(held.dob)) fail('the presentation would carry the birth date; nothing was written');
    process.stdout.write(`${JSON.stringify({ ok: true, account: owner.address, presentation: answer })}\n`);
} catch (cause) {
    fail(`the proof could not be made: ${cause.message}`);
}
