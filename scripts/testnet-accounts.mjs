// Creates the Concordium TESTNET accounts this project works with, and funds them from the testnet faucet:
//
//   owner     the person a persona belongs to: registers the persona and links its keys
//   gate      the service that checks callers and anchors receipts
//   sponsor   pays the network fee for other people's transactions
//
// Run it with `pnpm --filter @playdeck/scripts testnet:accounts`. It is safe to run again: it picks up where it
// stopped, and creates or funds only what is missing.
//
// Everything secret is written to `infra/local/secrets/` (ignored by git) and nothing secret is printed. These are
// test keys for a test network. Never reuse the seed phrase for an account that holds real value.
//
// How an account comes to exist on Concordium, which is what the steps below follow:
//   1. An identity provider checks a person and signs an identity object for them. The testnet provider used here
//      checks nothing: it shows a form of attributes and accepts whatever is sent. The script sends the made-up
//      values in TEST_ATTRIBUTES, so the identity belongs to no real person.
//   2. The holder of that identity deploys a credential on chain. Each credential opens one account.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    AccountAddress,
    AttributesKeys,
    ConcordiumGRPCWebClient,
    ConcordiumHdWallet,
    TransactionExpiry,
    createCredentialPayloadNoSeed,
    createIdentityRequestWithKeys,
    getAccountAddress,
    serializeCredentialDeploymentPayload,
    signCredentialTransaction,
} from '@concordium/web-sdk';
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';

const NETWORK = 'Testnet';
const WALLET_PROXY = 'https://wallet-proxy.testnet.concordium.com';
const NODE_URL = 'https://grpc.testnet.concordium.com';
const NODE_PORT = 20000;
// Identity provider 0 on testnet is "Concordium testnet IP".
const IDENTITY_PROVIDER = 0;
const IDENTITY_INDEX = 0;
const ROLES = ['owner', 'gate', 'sponsor'];
// The provider sends the browser here when it is done. Nothing listens there: the script only reads the address.
const REDIRECT_URI = 'http://localhost/confirm-identity';
// The only page the script will fill in: the testnet provider's own attribute form.
const TEST_VERIFIER_HOST = 'id-verifier.testnet.concordium.com';
// 24 words.
const SEED_STRENGTH_BITS = 256;
const TRANSACTION_LIFETIME_MS = 6 * 60 * 1000;
const POLL_EVERY_MS = 4000;
const POLL_LIMIT = 45;
const IDENTITY_VALID_YEARS = 5;

// The attributes of the test identity. All made up. The date of birth makes the holder an adult, which the
// "prove you are over 18" flow needs.
const TEST_ATTRIBUTES = {
    firstName: 'Test',
    lastName: 'Owner',
    sex: '0',
    dob: '19900101',
    countryOfResidence: 'DK',
    nationality: 'DK',
    idDocType: '0',
    idDocNo: 'TEST-0001',
    idDocIssuer: 'DK',
    idDocIssuedAt: '20250101',
    idDocExpiresAt: '20350101',
    nationalIdNo: 'TEST-0001',
    taxIdNo: 'TEST-0001',
};

// Matches one hidden form field and captures its name and value: <input type="hidden" ... name="x" value="y">
const HIDDEN_FIELD = /<input type="hidden"[^>]*\sname="([^"]+)"[^>]*\svalue="([^"]*)"/g;

const secretsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'infra', 'local', 'secrets');
const walletFile = join(secretsDir, 'testnet-wallet.json');
const client = new ConcordiumGRPCWebClient(NODE_URL, NODE_PORT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function save(state) {
    mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
    writeFileSync(walletFile, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    // writeFileSync applies the mode only when it creates the file.
    chmodSync(walletFile, 0o600);
}

function load() {
    if (existsSync(walletFile)) return JSON.parse(readFileSync(walletFile, 'utf8'));
    const state = {
        network: 'testnet',
        note: 'Test keys for Concordium testnet. Never use this seed phrase for real value.',
        seedPhrase: generateMnemonic(wordlist, SEED_STRENGTH_BITS),
        identityProvider: IDENTITY_PROVIDER,
        identityIndex: IDENTITY_INDEX,
        identityObject: null,
        accounts: [],
    };
    save(state);
    return state;
}

async function identityProvider() {
    const response = await fetch(`${WALLET_PROXY}/v1/ip_info`);
    if (!response.ok) throw new Error(`wallet proxy answered ${response.status} for the identity provider list`);
    const providers = await response.json();
    const provider = providers.find((entry) => entry.ipInfo.ipIdentity === IDENTITY_PROVIDER);
    if (provider === undefined) throw new Error(`identity provider ${IDENTITY_PROVIDER} is not offered on testnet`);
    return provider;
}

/**
 * Sends the testnet provider's attribute form. The hidden fields tie the form to this identity request, so they
 * are passed back as received. Returns where the provider sends the browser next.
 */
async function submitTestAttributes(html, pageUrl) {
    const fields = new URLSearchParams();
    for (const [, name, value] of html.matchAll(HIDDEN_FIELD)) fields.set(name, value);
    if (!fields.has('id_cred_pub')) throw new Error('the identity form has changed: its request fields are missing');
    for (const [name, value] of Object.entries(TEST_ATTRIBUTES)) fields.set(name, value);
    const expiry = new Date();
    expiry.setFullYear(expiry.getFullYear() + IDENTITY_VALID_YEARS);
    // The form's month field takes YYYY-MM.
    fields.set('expiry', expiry.toISOString().slice(0, 7));
    const action = /<form action="([^"]+)"/.exec(html)?.[1];
    if (action === undefined) throw new Error('the identity form has changed: it has no form address');
    const response = await fetch(new URL(action, pageUrl), { method: 'POST', body: fields, redirect: 'manual' });
    const location = response.headers.get('location');
    if (location === null) throw new Error(`the identity form was not accepted (status ${response.status})`);
    return new URL(location, pageUrl).toString();
}

/** Follows the provider's redirects by hand until it hands back the address where the identity will appear. */
async function requestIdentity(provider, idObjectRequest) {
    const query = new URLSearchParams({
        scope: 'identity',
        response_type: 'code',
        redirect_uri: REDIRECT_URI,
        state: JSON.stringify({ idObjectRequest }),
    });
    let url = `${provider.metadata.issuanceStart}?${query}`;
    for (let hop = 0; hop < 10; hop += 1) {
        if (url.startsWith(REDIRECT_URI)) {
            const codeUri = url.split('#code_uri=')[1];
            if (codeUri === undefined) throw new Error('the identity provider returned without an identity address');
            return codeUri;
        }
        const response = await fetch(url, { redirect: 'manual' });
        const location = response.headers.get('location');
        if (response.status >= 300 && response.status < 400 && location !== null) {
            url = new URL(location, url).toString();
            continue;
        }
        if (response.ok && new URL(url).hostname === TEST_VERIFIER_HOST) {
            url = await submitTestAttributes(await response.text(), url);
            continue;
        }
        throw new Error(`the identity provider stopped at ${new URL(url).origin} with status ${response.status}`);
    }
    throw new Error('the identity provider redirected more than ten times');
}

async function waitForIdentity(codeUri) {
    for (let attempt = 0; attempt < POLL_LIMIT; attempt += 1) {
        const response = await fetch(codeUri);
        if (response.ok) {
            const body = await response.json();
            if (body.status === 'done') return body.token.identityObject.value;
            if (body.status === 'error') throw new Error(`the identity provider refused the request: ${body.detail}`);
        }
        await sleep(POLL_EVERY_MS);
    }
    throw new Error('the identity was not issued in time');
}

async function ensureIdentity(state, provider, global) {
    if (state.identityObject !== null) return;
    console.log('requesting a test identity from', provider.ipInfo.ipDescription.name);
    const wallet = ConcordiumHdWallet.fromSeedPhrase(state.seedPhrase, NETWORK);
    const idObjectRequest = createIdentityRequestWithKeys({
        arsInfos: provider.arsInfos,
        // All but one of the anonymity revokers must agree before an identity can be disclosed.
        arThreshold: Math.min(Object.keys(provider.arsInfos).length - 1, 255),
        ipInfo: provider.ipInfo,
        globalContext: global,
        idCredSec: wallet.getIdCredSec(IDENTITY_PROVIDER, IDENTITY_INDEX).toString('hex'),
        prfKey: wallet.getPrfKey(IDENTITY_PROVIDER, IDENTITY_INDEX).toString('hex'),
        blindingRandomness: wallet.getSignatureBlindingRandomness(IDENTITY_PROVIDER, IDENTITY_INDEX).toString('hex'),
    });
    const codeUri = await requestIdentity(provider, idObjectRequest);
    state.identityObject = await waitForIdentity(codeUri);
    save(state);
    console.log('identity issued');
}

/** One random value per identity attribute, derived from the seed, as a credential needs. */
function attributeRandomness(wallet, credNumber) {
    const randomness = {};
    for (const [name, index] of Object.entries(AttributesKeys)) {
        // A TypeScript enum lists every member twice, by name and by number. Only the names are attributes.
        if (typeof index !== 'number') continue;
        randomness[name] = wallet
            .getAttributeCommitmentRandomness(IDENTITY_PROVIDER, IDENTITY_INDEX, credNumber, index)
            .toString('hex');
    }
    return randomness;
}

async function waitForAccount(address) {
    for (let attempt = 0; attempt < POLL_LIMIT; attempt += 1) {
        try {
            return await client.getAccountInfo(AccountAddress.fromBase58(address));
        } catch (cause) {
            // The node answers "not found" until the block holding the new account is final.
            if (attempt === POLL_LIMIT - 1) throw new Error(`account ${address} did not appear on chain`, { cause });
        }
        await sleep(POLL_EVERY_MS);
    }
    throw new Error(`account ${address} did not appear on chain`);
}

async function ensureAccount(state, provider, global, role, credNumber) {
    if (state.accounts.some((account) => account.role === role)) return;
    console.log(`opening the ${role} account`);
    const wallet = ConcordiumHdWallet.fromSeedPhrase(state.seedPhrase, NETWORK);
    const verifyKey = wallet.getAccountPublicKey(IDENTITY_PROVIDER, IDENTITY_INDEX, credNumber).toString('hex');
    const signKey = wallet.getAccountSigningKey(IDENTITY_PROVIDER, IDENTITY_INDEX, credNumber).toString('hex');
    const expiry = TransactionExpiry.fromDate(new Date(Date.now() + TRANSACTION_LIFETIME_MS));
    const credential = createCredentialPayloadNoSeed(
        {
            revealedAttributes: [],
            idObject: state.identityObject,
            globalContext: global,
            credNumber,
            ipInfo: provider.ipInfo,
            arsInfos: provider.arsInfos,
            attributeRandomness: attributeRandomness(wallet, credNumber),
            credentialPublicKeys: { keys: { 0: { schemeId: 'Ed25519', verifyKey } }, threshold: 1 },
            idCredSec: wallet.getIdCredSec(IDENTITY_PROVIDER, IDENTITY_INDEX).toString('hex'),
            prfKey: wallet.getPrfKey(IDENTITY_PROVIDER, IDENTITY_INDEX).toString('hex'),
            // The SDK's own field name carries this spelling.
            sigRetrievelRandomness: wallet
                .getSignatureBlindingRandomness(IDENTITY_PROVIDER, IDENTITY_INDEX)
                .toString('hex'),
        },
        expiry
    );
    const signature = await signCredentialTransaction(credential, signKey);
    const payload = serializeCredentialDeploymentPayload([signature], credential);
    const transaction = await client.sendCredentialDeploymentTransaction(payload, expiry);
    const credId = credential.unsignedCdi.credId;
    const address = getAccountAddress(credId).address;
    // Saved before waiting, so a run that is interrupted here does not try to open the same account twice.
    state.accounts.push({ role, credNumber, address, credId, verifyKey, signKey, deployTransaction: String(transaction) });
    save(state);
    await waitForAccount(address);
}

async function balanceOf(address) {
    const info = await client.getAccountInfo(AccountAddress.fromBase58(address));
    return info.accountAmount.microCcdAmount;
}

async function ensureFunded(account) {
    if ((await balanceOf(account.address)) > 0n) return;
    console.log(`asking the faucet to fund the ${account.role} account`);
    const response = await fetch(`${WALLET_PROXY}/v0/testnetGTUDrop/${account.address}`, { method: 'PUT' });
    if (!response.ok) throw new Error(`the faucet answered ${response.status} for the ${account.role} account`);
    for (let attempt = 0; attempt < POLL_LIMIT; attempt += 1) {
        await sleep(POLL_EVERY_MS);
        if ((await balanceOf(account.address)) > 0n) return;
    }
    throw new Error(`the faucet transfer to the ${account.role} account did not arrive in time`);
}

/** The key file format the Concordium tools and SDK read (the Browser Wallet's account export). */
function writeKeyFile(account) {
    const file = join(secretsDir, `testnet-${account.role}.export`);
    const content = {
        type: 'concordium-browser-wallet-account',
        v: 0,
        environment: 'testnet',
        value: {
            accountKeys: {
                keys: { 0: { keys: { 0: { signKey: account.signKey, verifyKey: account.verifyKey } }, threshold: 1 } },
                threshold: 1,
            },
            credentials: { 0: account.credId },
            address: account.address,
        },
    };
    writeFileSync(file, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
}

const MICRO_CCD_PER_CCD = 1_000_000n;

const state = load();
const provider = await identityProvider();
const global = await client.getCryptographicParameters();
await ensureIdentity(state, provider, global);
for (const [credNumber, role] of ROLES.entries()) {
    await ensureAccount(state, provider, global, role, credNumber);
}
for (const account of state.accounts) {
    await ensureFunded(account);
    writeKeyFile(account);
    const balance = await balanceOf(account.address);
    console.log(`${account.role.padEnd(8)} ${account.address}  ${balance / MICRO_CCD_PER_CCD} CCD`);
}
console.log(`keys are in ${secretsDir}`);
