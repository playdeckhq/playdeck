// Registers the demonstration persona on Concordium TESTNET, the way any persona on Playdeck will be registered:
//
//   1. Key Registry (CIS-8): bind the persona's own key, an Ethereum-style key, to its owner's Concordium account.
//      The key signs a statement naming the account, so nobody can bind a key they do not hold.
//   2. Agent Registry (CIS-8004): mint the agent entry for the persona, pointing at that key. Its token address
//      is the badge.
//   3. Publish the Agent Card and pin its hash on chain, so anyone can check the card was not swapped.
//
// Run `testnet-accounts.mjs` first. This script is safe to run again: it does only the steps that are missing.
// Concordium's hosted registry service builds each contract call; this script signs with the owner's test key
// and sends it. Secrets stay in `infra/local/secrets/`; nothing secret is printed.
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildAccountSigner, parseWallet } from '@concordium/web-sdk';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { NETWORK, registry, send } from './lib/concordium.mjs';

// The persona's key is an Ethereum-style key for Base Sepolia, the test network its payments run on.
const KEY_NAMESPACE = 'eip155:84532';
const KEY_TYPE = 'secp256k1-uncompressed';
const PROOF_SCHEME = 'ethereum-personal-sign';
const CARD_URL = 'https://www.playdeck.co/agents/demo/agent-card.json';

const here = dirname(fileURLToPath(import.meta.url));
const secretsDir = join(here, '..', 'infra', 'local', 'secrets');
const personaFile = join(secretsDir, 'testnet-persona.json');
const cardFile = join(here, '..', 'apps', 'console', 'public', 'agents', 'demo', 'agent-card.json');

function saveSecret(file, value) {
    mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
    writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
}

function loadPersona() {
    if (existsSync(personaFile)) return JSON.parse(readFileSync(personaFile, 'utf8'));
    const privateKey = generatePrivateKey();
    const account = privateKeyToAccount(privateKey);
    const persona = { note: 'Test key for the demonstration persona. Testnet only.', privateKey, publicKey: account.publicKey, address: account.address };
    saveSecret(personaFile, persona);
    return persona;
}

const ownerExport = readFileSync(join(secretsDir, 'testnet-owner.export'), 'utf8');
const owner = JSON.parse(ownerExport).value.address;
const signer = buildAccountSigner(parseWallet(ownerExport));
const persona = loadPersona();
const personaAccount = privateKeyToAccount(persona.privateKey);
const key = { namespace: KEY_NAMESPACE, key_type: KEY_TYPE, public_key_hex: persona.publicKey.slice(2) };
/** Sends one call the registry service built and says which transaction made it final. */
async function sendAndReport(built) {
    console.log(`  ${built.receive_name} final in transaction ${await send(built, owner, signer)}`);
}

console.log('owner account', owner);
console.log('persona key  ', persona.address, `(${KEY_NAMESPACE})`);

// 1. Bind the key to the owner.
const binding = await registry('owner_of_key', { external_key: key });
if (binding === null || binding.owner === undefined) {
    console.log('binding the persona key to the owner');
    const canonical = await registry('build_cis8_canonical_bytes', {
        concordium_account: owner,
        external_namespace: KEY_NAMESPACE,
        external_key_namespace: KEY_NAMESPACE,
        external_key_type: KEY_TYPE,
        external_public_key_hex: key.public_key_hex,
        proof_scheme: PROOF_SCHEME,
    });
    const signature = await personaAccount.signMessage({ message: { raw: `0x${canonical.bytes_hex}` } });
    const built = await registry('build_cis8_register', {
        external_key: key,
        proof: { scheme: PROOF_SCHEME, signature_hex: signature.slice(2) },
        metadata: [],
        sender: owner,
    });
    await sendAndReport(built);
} else {
    console.log('key already bound to', binding.owner);
}

// 2. Mint the agent entry.
const reference = { contract_address: { index: 12801, subindex: 0 }, kind: 'Cis8', key };
let agent = await registry('agent_by_external_reference', { external_reference: reference });
if (agent === null || agent.token_id === undefined) {
    console.log('registering the persona as an agent');
    const built = await registry('build_register', { external_reference: reference, initial_metadata: [], sender: owner });
    await sendAndReport(built);
    agent = await registry('agent_by_external_reference', { external_reference: reference });
    if (agent === null || agent.token_id === undefined) throw new Error('the agent was registered but the registry does not list it yet; run again');
}
console.log('agent number ', agent.token_id, '| badge', agent.token_address);

// 3. Publish the card and pin its hash.
const card = await registry('build_agent_card', {
    name: 'Playdeck demo persona',
    description:
        'A demonstration persona on Playdeck. It acts for its owner, asks before anything leaves the owner\'s accounts, and answers only agents that have a verified owner.',
    agent_uri: CARD_URL,
    owner_account: owner,
    token_id: String(agent.token_id),
    version: '0.1.0',
    skills: [
        { id: 'schedule', name: 'Schedule a meeting', description: 'Agrees a time with another persona and proposes it to both owners.', tags: ['calendar'] },
        { id: 'introduce', name: 'Ask for an introduction', description: 'Passes an introduction request to its owner.', tags: ['network'] },
    ],
    provider: { organization: 'Playdeck', url: 'https://www.playdeck.co' },
    documentation_url: 'https://www.playdeck.co/#concordium',
    external_reference: { kind: 'Cis8', namespace: KEY_NAMESPACE, identifier: persona.address },
});
// The service returns the card as text. Those exact bytes are what gets hosted and hashed: re-serialising the
// JSON could change a space or the key order and the pinned hash would no longer match.
const cardText = card.agent_card_json;
if (typeof cardText !== 'string') throw new Error('the registry service returned no card');
const cardHash = createHash('sha256').update(cardText).digest('hex');
if (card.metadata_hash_hex !== cardHash) {
    throw new Error('the card bytes do not match the hash the registry service computed for them');
}
mkdirSync(dirname(cardFile), { recursive: true });
writeFileSync(cardFile, cardText);
console.log('card written ', cardFile.replace(join(here, '..'), '.'), '| sha256', cardHash);

if (agent.agent_uri !== CARD_URL || agent.metadata_hash_hex !== cardHash) {
    console.log('pinning the card address and hash on chain');
    const built = await registry('build_set_agent_uri', {
        token_id: String(agent.token_id),
        agent_uri: CARD_URL,
        metadata_hash_hex: cardHash,
        sender: owner,
    });
    await sendAndReport(built);
} else {
    console.log('card address and hash already pinned');
}

saveSecret(join(secretsDir, 'testnet-agent.json'), {
    network: NETWORK,
    owner,
    tokenId: String(agent.token_id),
    badge: agent.token_address,
    cardUrl: CARD_URL,
    cardHash,
    key: { namespace: KEY_NAMESPACE, address: persona.address },
});
console.log('done. Publish the site so the card is served, then check the badge:', agent.token_address);
