import { createHash } from 'node:crypto';

import { solanaAddressFromPublicKey } from '@linkgate/core';
import { ed25519 } from '@noble/curves/ed25519.js';

import { canonicalMessage } from './canonical';
import type { Owner } from './owner';
import { builtCall, field, type RegistryService } from './registry';

// Linking: giving an agent that lives on another chain a verified owner on Concordium, in three calls signed by
// the owner's account.
//
//   1. Key Registry (CIS-8): the agent's key is bound to the owner's account. The key signs a statement naming
//      the account, so nobody can bind a key they do not hold.
//   2. Agent Registry (CIS-8004): an agent entry is made for that key. Its token address is the badge.
//   3. The Agent Card is published, and its address and hash are pinned on chain.
//
// The chain is the only memory this needs. Each step first reads what is already there and does nothing when
// the step is done, so a run that stopped half-way is simply run again, and never registers a second agent.

/** Concordium testnet: the Key Registry contract, and the genesis hash that names the network. */
const KEY_REGISTRY = { index: 12801, subindex: 0 };
const GENESIS_HASH = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';


/** After a call is final, the registry's index can take a moment to show it. It is asked this many times. */
const INDEX_READS = 6;
const INDEX_WAIT_MS = 3_000;

export class LinkError extends Error {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = 'LinkError';
    }
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

/** An agent's key, as linking needs it: what the Key Registry stores about it, and how it proves itself. */
export interface AgentKey {
    /** The key's address on its own chain. */
    address: string;
    /** The form the public key is registered in. */
    keyType: 'secp256k1-uncompressed' | 'ed25519';
    publicKeyHex: string;
    /** How the key signs the statement that names its owner. */
    proofScheme: 'ethereum-personal-sign' | 'solana-ed25519';
    /** Signs the statement the way the proof scheme says, and returns the signature in hex. */
    signStatement(statement: Uint8Array): Promise<string>;
}

/** The parts of an Ethereum-style account that linking uses. A viem local account fits. */
export interface EthereumKey {
    address: `0x${string}`;
    /** The uncompressed public key: 0x04 followed by 64 bytes, in hex. */
    publicKey: `0x${string}`;
    signMessage(args: { message: { raw: Uint8Array } }): Promise<`0x${string}`>;
}

/** An Ethereum-style key: registered in its full form, and proving itself with a personal_sign signature. */
export function ethereumAgentKey(account: EthereumKey): AgentKey {
    return {
        address: account.address,
        keyType: 'secp256k1-uncompressed',
        publicKeyHex: account.publicKey.slice(2),
        proofScheme: 'ethereum-personal-sign',
        signStatement: async (statement) => (await account.signMessage({ message: { raw: statement } })).slice(2),
    };
}

const ED25519_SEED_BYTES = 32;
// A Solana keypair file holds the seed followed by the public key.
const SOLANA_KEYPAIR_BYTES = 64;

/** A Solana key: an ed25519 key that signs the statement's bytes directly. Takes the 32-byte seed or the 64-byte keypair. */
export function solanaAgentKey(secretKey: Uint8Array): AgentKey {
    if (secretKey.length !== ED25519_SEED_BYTES && secretKey.length !== SOLANA_KEYPAIR_BYTES) {
        throw new LinkError('a Solana secret key is 32 bytes, or 64 with its public key');
    }
    const seed = secretKey.slice(0, ED25519_SEED_BYTES);
    const publicKeyHex = hex(ed25519.getPublicKey(seed));
    return {
        address: solanaAddressFromPublicKey(publicKeyHex),
        keyType: 'ed25519',
        publicKeyHex,
        proofScheme: 'solana-ed25519',
        signStatement: async (statement) => hex(ed25519.sign(statement, seed)),
    };
}

export interface LinkInput {
    agent: AgentKey;
    /** CAIP-2 id of the chain the agent's key belongs to, for example `eip155:84532`. */
    chain: string;
    owner: Owner;
    registry: RegistryService;
    card: {
        name: string;
        description: string;
        /** The public HTTPS address the card will be served from. */
        url: string;
        /** Where other agents reach this agent, if it takes requests. Goes into the card. */
        serviceUrl?: string;
        version?: string;
    };
    /** Stores the card's exact bytes, so the owner can put them at `card.url`. */
    saveCard(text: string): Promise<void>;
    /** Resolves once `url` serves bytes with this SHA-256. Throws when it gives up waiting. */
    waitUntilHosted(url: string, sha256Hex: string): Promise<void>;
    log(line: string): void;
    /** Waits between reads of the registry's index. Tests pass their own. */
    sleep?: (ms: number) => Promise<void>;
}

export interface Linked {
    owner: string;
    /** The agent's number in the Agent Registry. */
    tokenId: string;
    /** The agent's token address: what it shows callers. */
    badge: string;
    cardUrl: string;
    cardHash: string;
    /** The calls this run sent. Empty when everything was already in place. */
    transactions: { step: 'bind_key' | 'register' | 'pin_card'; hash: string }[];
}

export async function link(input: LinkInput): Promise<Linked> {
    const { agent, chain, owner, registry, log } = input;
    const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    if (!input.card.url.startsWith('https://')) throw new LinkError('the card address must be a public https address');
    const key = { namespace: chain, key_type: agent.keyType, public_key_hex: agent.publicKeyHex };
    const transactions: Linked['transactions'] = [];

    // 1. Bind the key to the owner.
    const binding = await registry.call('owner_of_key', { external_key: key });
    const boundTo = field(binding, 'status') === 'Active' ? field(binding, 'owner') : undefined;
    if (boundTo !== undefined && boundTo !== owner.account) {
        // Binding it again would take the key away from that account. That is never done by accident.
        throw new LinkError(`this key is already bound to another owner, ${boundTo}. Nothing was changed`);
    }
    if (boundTo === owner.account) {
        log(`1 of 3  key already bound to ${owner.account}`);
    } else {
        const statement = canonicalMessage({
            account: owner.account,
            contract: { index: BigInt(KEY_REGISTRY.index), subindex: BigInt(KEY_REGISTRY.subindex) },
            genesisHash: GENESIS_HASH,
            namespace: chain,
            keyType: agent.keyType,
            publicKeyHex: agent.publicKeyHex,
            proofScheme: agent.proofScheme,
        });
        const theirs = await registry.call('build_cis8_canonical_bytes', {
            concordium_account: owner.account,
            external_namespace: chain,
            external_key_namespace: chain,
            external_key_type: agent.keyType,
            external_public_key_hex: agent.publicKeyHex,
            proof_scheme: agent.proofScheme,
        });
        // The key signs only what was built here. If the service would have it sign something else, stop.
        if (field(theirs, 'bytes_hex')?.toLowerCase() !== hex(statement)) {
            throw new LinkError('the registry service and this program disagree on the statement to sign. Nothing was signed');
        }
        const signature = await agent.signStatement(statement);
        const built = await registry.call('build_cis8_register', {
            external_key: key,
            proof: { scheme: agent.proofScheme, signature_hex: signature },
            metadata: [],
            sender: owner.account,
        });
        const hash = await owner.send(builtCall(built, 'build_cis8_register'));
        transactions.push({ step: 'bind_key', hash });
        log(`1 of 3  key bound to ${owner.account} in transaction ${hash}`);
    }

    // 2. Make the agent entry.
    const reference = { contract_address: KEY_REGISTRY, kind: 'Cis8', key };
    const readAgent = (): Promise<unknown> => registry.call('agent_by_external_reference', { external_reference: reference });
    let entry = await readAgent();
    if (field(entry, 'token_id') === undefined) {
        const built = await registry.call('build_register', { external_reference: reference, initial_metadata: [], sender: owner.account });
        const hash = await owner.send(builtCall(built, 'build_register'));
        transactions.push({ step: 'register', hash });
        for (let read = 0; read < INDEX_READS && field(entry, 'token_id') === undefined; read += 1) {
            if (read > 0) await sleep(INDEX_WAIT_MS);
            entry = await readAgent();
        }
        if (field(entry, 'token_id') === undefined) {
            throw new LinkError(`the agent was registered in transaction ${hash}, and the registry does not list it yet. Run this again in a minute`);
        }
        log(`2 of 3  agent registered in transaction ${hash}`);
    } else {
        log('2 of 3  agent already registered');
    }
    const tokenId = field(entry, 'token_id');
    const badge = field(entry, 'token_address');
    if (tokenId === undefined || badge === undefined) throw new LinkError('the registry lists the agent without a number or a badge');
    if (field(entry, 'owner_account') !== owner.account) {
        throw new LinkError(`agent ${tokenId} for this key belongs to another owner, ${field(entry, 'owner_account') ?? 'unknown'}. Nothing more was changed`);
    }

    // 3. Publish the card and pin its address and hash.
    const card = await registry.call('build_agent_card', {
        name: input.card.name,
        description: input.card.description,
        agent_uri: input.card.url,
        owner_account: owner.account,
        token_id: tokenId,
        version: input.card.version ?? '0.1.0',
        external_reference: { kind: 'Cis8', namespace: chain, identifier: agent.address },
        ...(input.card.serviceUrl === undefined ? {} : { services: { a2a: input.card.serviceUrl } }),
    });
    // The service returns the card as text. Those exact bytes are hosted and hashed: writing the JSON out again
    // could move a space or reorder a key, and the pinned hash would no longer match.
    const cardText = field(card, 'agent_card_json');
    if (cardText === undefined) throw new LinkError('the registry service returned no Agent Card');
    const cardHash = createHash('sha256').update(cardText).digest('hex');
    if (field(card, 'metadata_hash_hex') !== cardHash) throw new LinkError('the Agent Card does not match the hash the registry service gave for it');
    await input.saveCard(cardText);

    if (field(entry, 'agent_uri') === input.card.url && field(entry, 'metadata_hash_hex') === cardHash) {
        log('3 of 3  card address and hash already pinned');
    } else {
        log(`        waiting for ${input.card.url} to serve the card (sha256 ${cardHash})`);
        // Pinning comes last. A hash pinned before the card is up would make every check of the badge fail.
        await input.waitUntilHosted(input.card.url, cardHash);
        const built = await registry.call('build_set_agent_uri', { token_id: tokenId, agent_uri: input.card.url, metadata_hash_hex: cardHash, sender: owner.account });
        const hash = await owner.send(builtCall(built, 'build_set_agent_uri'));
        transactions.push({ step: 'pin_card', hash });
        log(`3 of 3  card pinned in transaction ${hash}`);
    }

    return { owner: owner.account, tokenId, badge, cardUrl: input.card.url, cardHash, transactions };
}

/** What the chain is told when an owner switches an agent off. Public, like everything on chain. */
const OFF_REASON = 'Switched off by its owner';

/**
 * The owner's off switch: revokes an agent's entry in the Agent Registry. Once that is final, every gate turns
 * the agent away. It cannot be undone: the entry stays on chain, marked as revoked.
 *
 * `reference` is the agent's number or its badge. Returns the transaction, or null when the agent was already off.
 */
export async function switchOff(input: { reference: string; owner: Owner; registry: RegistryService }): Promise<{ tokenId: string; transaction: string | null }> {
    const { owner, registry } = input;
    const reference = input.reference.trim();
    // An agent's number is digits only. Anything else is taken as a badge.
    const entry = /^[0-9]+$/.test(reference)
        ? await registry.call('agent_of', { token_id: reference })
        : await registry.call('agent_by_token_address', { token_address: reference });
    const tokenId = field(entry, 'token_id');
    if (tokenId === undefined) throw new LinkError('no agent with that number or badge is registered on Concordium');
    if (field(entry, 'owner_account') !== owner.account) {
        throw new LinkError(`agent ${tokenId} belongs to another owner, ${field(entry, 'owner_account') ?? 'unknown'}. Only its owner can switch it off`);
    }
    if (field(entry, 'status') !== 'Active') return { tokenId, transaction: null };
    const built = await registry.call('build_revoke', { token_id: tokenId, reason: OFF_REASON, sender: owner.account });
    return { tokenId, transaction: await owner.send(builtCall(built, 'build_revoke')) };
}

/** How often, and for how long, a card's address is asked before giving up: every 10 seconds for 10 minutes. */
const HOSTING_POLL_MS = 10_000;
const HOSTING_WAIT_MS = 10 * 60 * 1000;
/** A card is a few kilobytes of JSON. Anything larger is not a card, and is not read to the end. */
const MAX_CARD_BYTES = 262_144;

/** Waits until `url` serves bytes whose SHA-256 is `sha256Hex`. The default `waitUntilHosted` for `link`. */
export async function waitUntilHosted(
    url: string,
    sha256Hex: string,
    options: { fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; now?: () => number } = {}
): Promise<void> {
    const send = options.fetch ?? fetch;
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const now = options.now ?? Date.now;
    const deadline = now() + HOSTING_WAIT_MS;
    let seen = 'no answer yet';
    for (;;) {
        try {
            // The card's own address is asked, with no cache in between: a stale copy would look like a wrong card.
            const response = await send(url, { headers: { Accept: 'application/json' }, cache: 'no-store', signal: AbortSignal.timeout(HOSTING_POLL_MS) });
            if (response.ok) {
                const body = new Uint8Array(await response.arrayBuffer());
                if (body.length <= MAX_CARD_BYTES && createHash('sha256').update(body).digest('hex') === sha256Hex) return;
                seen = 'it serves something else';
            } else {
                seen = `it answers ${response.status}`;
                await response.body?.cancel();
            }
        } catch (cause) {
            seen = cause instanceof Error ? cause.message : 'it cannot be reached';
        }
        if (now() + HOSTING_POLL_MS > deadline) throw new LinkError(`${url} did not serve the card within ten minutes (${seen}). Put the card there and run this again`);
        await sleep(HOSTING_POLL_MS);
    }
}
