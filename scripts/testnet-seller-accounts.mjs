// Creates one extra Concordium TESTNET account for a made-up test seller on the market, the same way
// `testnet-accounts.mjs` creates the test owner: a test identity from the testnet identity provider (which checks
// nothing and accepts whatever attributes are sent), one credential that opens one account, and a faucet top-up.
//
// Run: node testnet-seller-accounts.mjs <nora|felix|ivy>
//
// Each seller has its own seed phrase and its own files, so no seller shares keys with the test owner or another
// seller:
//   infra/local/secrets/testnet-seller-<name>-wallet.json   seed phrase, identity object, account keys
//   infra/local/secrets/testnet-seller-<name>.export        the account in the Browser Wallet export format
// It is safe to run again: it resumes from its own wallet file and does only what is missing. Nothing secret is
// printed. Testnet only; never reuse these seed phrases for an account that holds real value.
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
// A seller has one account, its first credential. The proof script reads it under this role.
const ROLE = 'owner';
const CRED_NUMBER = 0;
const REDIRECT_URI = 'http://localhost/confirm-identity';
const TEST_VERIFIER_HOST = 'id-verifier.testnet.concordium.com';
const SEED_STRENGTH_BITS = 256;
const TRANSACTION_LIFETIME_MS = 6 * 60 * 1000;
const POLL_EVERY_MS = 4000;
const POLL_LIMIT = 45;
const IDENTITY_VALID_YEARS = 5;
const MICRO_CCD_PER_CCD = 1_000_000n;

// Made-up test identities: no real person. Every birth date makes the holder an adult (the "over 18" proof needs
// that). Felix lives in Germany so he can also prove EU residence.
const SELLERS = {
    nora: { firstName: 'Nora', lastName: 'Lindqvist', sex: '2', dob: '19920314', country: 'SE', doc: 'TEST-NORA-0001' },
    felix: { firstName: 'Felix', lastName: 'Brandt', sex: '1', dob: '19880921', country: 'DE', doc: 'TEST-FELIX-0001' },
    ivy: { firstName: 'Ivy', lastName: 'Calder', sex: '2', dob: '19950607', country: 'GB', doc: 'TEST-IVY-0001' },
};

// The provider's form now spreads a tag's attributes over several lines, so `testnet-accounts.mjs`'s one-line
// patterns no longer find them. These read one tag at a time, whatever the spacing:
// one whole <input ...> tag,
const INPUT_TAG = /<input\b[^>]*>/g;
// and one attribute of a tag, captured by name: name="value".
const attribute = (tag, name) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
// The address the form is sent to: <form ... action="x" ...>.
const FORM_ACTION = /<form\b[^>]*\saction="([^"]+)"/;

const sellerName = process.argv[2];
const seller = SELLERS[sellerName];
if (seller === undefined) {
    console.error(`usage: node testnet-seller-accounts.mjs <${Object.keys(SELLERS).join('|')}>`);
    process.exit(2);
}
const testAttributes = {
    firstName: seller.firstName,
    lastName: seller.lastName,
    sex: seller.sex,
    dob: seller.dob,
    countryOfResidence: seller.country,
    nationality: seller.country,
    idDocType: '0',
    idDocNo: seller.doc,
    idDocIssuer: seller.country,
    idDocIssuedAt: '20250101',
    idDocExpiresAt: '20350101',
    nationalIdNo: seller.doc,
    taxIdNo: seller.doc,
};

const secretsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'infra', 'local', 'secrets');
const walletFile = join(secretsDir, `testnet-seller-${sellerName}-wallet.json`);
const exportFile = join(secretsDir, `testnet-seller-${sellerName}.export`);
const client = new ConcordiumGRPCWebClient(NODE_URL, NODE_PORT);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function writeSecret(file, text) {
    mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
    writeFileSync(file, text, { mode: 0o600 });
    // writeFileSync applies the mode only when it creates the file.
    chmodSync(file, 0o600);
}

const save = (state) => writeSecret(walletFile, `${JSON.stringify(state, null, 2)}\n`);

function load() {
    if (existsSync(walletFile)) return JSON.parse(readFileSync(walletFile, 'utf8'));
    const state = {
        network: 'testnet',
        note: `Test keys for the made-up market seller "${sellerName}" on Concordium testnet. Never use this seed phrase for real value.`,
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

async function submitTestAttributes(html, pageUrl) {
    const fields = new URLSearchParams();
    for (const [tag] of html.matchAll(INPUT_TAG)) {
        const name = attribute(tag, 'name');
        const value = attribute(tag, 'value');
        if (attribute(tag, 'type') === 'hidden' && name !== undefined && value !== undefined) fields.set(name, value);
    }
    if (!fields.has('id_cred_pub')) throw new Error('the identity form has changed: its request fields are missing');
    for (const [name, value] of Object.entries(testAttributes)) fields.set(name, value);
    const expiry = new Date();
    expiry.setFullYear(expiry.getFullYear() + IDENTITY_VALID_YEARS);
    // The form's month field takes YYYY-MM.
    fields.set('expiry', expiry.toISOString().slice(0, 7));
    const action = FORM_ACTION.exec(html)?.[1];
    if (action === undefined) throw new Error('the identity form has changed: it has no form address');
    const response = await fetch(new URL(action, pageUrl), { method: 'POST', body: fields, redirect: 'manual' });
    const location = response.headers.get('location');
    if (location === null) throw new Error(`the identity form was not accepted (status ${response.status})`);
    return new URL(location, pageUrl).toString();
}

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
    console.log(`requesting a test identity for ${sellerName} from`, provider.ipInfo.ipDescription.name);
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

async function ensureAccount(state, provider, global) {
    const existing = state.accounts.find((account) => account.role === ROLE);
    if (existing !== undefined) {
        await waitForAccount(existing.address);
        return;
    }
    console.log(`opening the account for ${sellerName}`);
    const wallet = ConcordiumHdWallet.fromSeedPhrase(state.seedPhrase, NETWORK);
    const verifyKey = wallet.getAccountPublicKey(IDENTITY_PROVIDER, IDENTITY_INDEX, CRED_NUMBER).toString('hex');
    const signKey = wallet.getAccountSigningKey(IDENTITY_PROVIDER, IDENTITY_INDEX, CRED_NUMBER).toString('hex');
    const expiry = TransactionExpiry.fromDate(new Date(Date.now() + TRANSACTION_LIFETIME_MS));
    const credential = createCredentialPayloadNoSeed(
        {
            revealedAttributes: [],
            idObject: state.identityObject,
            globalContext: global,
            credNumber: CRED_NUMBER,
            ipInfo: provider.ipInfo,
            arsInfos: provider.arsInfos,
            attributeRandomness: attributeRandomness(wallet, CRED_NUMBER),
            credentialPublicKeys: { keys: { 0: { schemeId: 'Ed25519', verifyKey } }, threshold: 1 },
            idCredSec: wallet.getIdCredSec(IDENTITY_PROVIDER, IDENTITY_INDEX).toString('hex'),
            prfKey: wallet.getPrfKey(IDENTITY_PROVIDER, IDENTITY_INDEX).toString('hex'),
            // The SDK's own field name carries this spelling.
            sigRetrievelRandomness: wallet.getSignatureBlindingRandomness(IDENTITY_PROVIDER, IDENTITY_INDEX).toString('hex'),
        },
        expiry
    );
    const signature = await signCredentialTransaction(credential, signKey);
    const payload = serializeCredentialDeploymentPayload([signature], credential);
    const transaction = await client.sendCredentialDeploymentTransaction(payload, expiry);
    const credId = credential.unsignedCdi.credId;
    const address = getAccountAddress(credId).address;
    // Saved before waiting, so a run that is interrupted here does not try to open the same account twice.
    state.accounts.push({ role: ROLE, credNumber: CRED_NUMBER, address, credId, verifyKey, signKey, deployTransaction: String(transaction) });
    save(state);
    await waitForAccount(address);
}

async function balanceOf(address) {
    const info = await client.getAccountInfo(AccountAddress.fromBase58(address));
    return info.accountAmount.microCcdAmount;
}

async function ensureFunded(account) {
    if ((await balanceOf(account.address)) > 0n) return;
    console.log(`asking the faucet to fund the account of ${sellerName}`);
    const response = await fetch(`${WALLET_PROXY}/v0/testnetGTUDrop/${account.address}`, { method: 'PUT' });
    if (!response.ok) throw new Error(`the faucet answered ${response.status}`);
    for (let attempt = 0; attempt < POLL_LIMIT; attempt += 1) {
        await sleep(POLL_EVERY_MS);
        if ((await balanceOf(account.address)) > 0n) return;
    }
    throw new Error('the faucet transfer did not arrive in time');
}

/** The key file format the Concordium tools and SDK read (the Browser Wallet's account export). */
function writeKeyFile(account) {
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
    writeSecret(exportFile, `${JSON.stringify(content, null, 2)}\n`);
}

const state = load();
const provider = await identityProvider();
const global = await client.getCryptographicParameters();
await ensureIdentity(state, provider, global);
await ensureAccount(state, provider, global);
const account = state.accounts.find((entry) => entry.role === ROLE);
await ensureFunded(account);
writeKeyFile(account);
const balance = await balanceOf(account.address);
console.log(`${sellerName.padEnd(6)} ${account.address}  ${balance / MICRO_CCD_PER_CCD} CCD`);
