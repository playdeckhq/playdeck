import { writeFile } from 'node:fs/promises';

import { solanaAddressFromPublicKey } from '@linkgate/core';
import { ed25519 } from '@noble/curves/ed25519.js';

// A key for an agent that has none: most agents built with a framework live on no chain at all. It is an ed25519
// key, because CIS-8's `solana-ed25519` proof scheme signs the statement's raw bytes, so any ed25519 key can be
// bound to an owner's Concordium account, whatever chain label it is bound under.
//
// The file is written in the form Solana's own tools use for a keypair (a JSON list of the 32-byte seed followed by
// the 32-byte public key), so every command that reads a key with `--key file:<path>` reads this one too.

export interface GeneratedKey {
    path: string;
    publicKeyHex: string;
    /** The public key in base58, the form an ed25519 key's address takes in card references. */
    address: string;
}

/**
 * Makes a new ed25519 key and stores it at `path`, readable by its owner only (0600). Never overwrites a file:
 * a key that is lost cannot be made again, and an agent bound to it would lose its owner.
 */
export async function generateAgentKey(path: string): Promise<GeneratedKey> {
    const seed = ed25519.utils.randomSecretKey();
    const publicKey = ed25519.getPublicKey(seed);
    const keypair = new Uint8Array(64);
    keypair.set(seed);
    keypair.set(publicKey, 32);
    try {
        await writeFile(path, JSON.stringify(Array.from(keypair)), { mode: 0o600, flag: 'wx' });
    } finally {
        seed.fill(0);
        keypair.fill(0);
    }
    const publicKeyHex = Buffer.from(publicKey).toString('hex');
    return { path, publicKeyHex, address: solanaAddressFromPublicKey(publicKeyHex) };
}
