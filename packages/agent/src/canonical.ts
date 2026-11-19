import { sha256 } from '@noble/hashes/sha2.js';
import { createBase58check } from '@scure/base';

// The statement an agent's key signs to say "this Concordium account owns me": the canonical message of the Key
// Registry standard (CIS-8). Concordium's registry service can build these bytes too. They are built here as
// well, and the two are compared before anything is signed, so the key never signs bytes whose meaning this
// program has not worked out for itself.
//
// Layout, all integers little-endian:
//   "CIS-8/v1/canonical"  account (32 bytes)  contract index u64  contract subindex u64  genesis hash (32 bytes)
//   String(external namespace)  String(key namespace) String(key type) Bytestring(public key)  String(proof scheme)
// where String and Bytestring are a u32 length followed by the bytes.

const PREFIX = 'CIS-8/v1/canonical';
const ACCOUNT_BYTES = 32;
// A Concordium account address in base58 carries one version byte before the 32 bytes of the address.
const ACCOUNT_VERSION = 1;
const HASH_BYTES = 32;

// Matches bytes written in hex: an even number of characters, each 0 to 9 or a to f, in either case.
const HEX = /^(?:[0-9a-fA-F]{2})+$/;

const base58check = createBase58check(sha256);

export interface CanonicalInput {
    /** The owner's Concordium account, in base58. */
    account: string;
    /** The Key Registry contract the binding will be made in. */
    contract: { index: bigint; subindex: bigint };
    /** The genesis block hash of the Concordium network, in hex. It ties the statement to one network. */
    genesisHash: string;
    /** CAIP-2 id of the chain the key belongs to. */
    namespace: string;
    keyType: string;
    publicKeyHex: string;
    proofScheme: string;
}

function u32(value: number): Uint8Array {
    const out = new Uint8Array(4);
    new DataView(out.buffer).setUint32(0, value, true);
    return out;
}

function u64(value: bigint): Uint8Array {
    const out = new Uint8Array(8);
    new DataView(out.buffer).setBigUint64(0, value, true);
    return out;
}

function withLength(bytes: Uint8Array): Uint8Array[] {
    return [u32(bytes.length), bytes];
}

function text(value: string): Uint8Array[] {
    return withLength(new TextEncoder().encode(value));
}

function fromHex(value: string, what: string): Uint8Array {
    if (!HEX.test(value)) throw new Error(`${what} is not written in hex`);
    return Uint8Array.from(Buffer.from(value, 'hex'));
}

/** The 32 bytes of a Concordium account address. Throws when the address is mistyped: base58check carries a checksum. */
export function accountBytes(account: string): Uint8Array {
    let decoded: Uint8Array;
    try {
        decoded = base58check.decode(account);
    } catch (cause) {
        throw new Error('that is not a Concordium account address', { cause });
    }
    if (decoded.length !== ACCOUNT_BYTES + 1 || decoded[0] !== ACCOUNT_VERSION) throw new Error('that is not a Concordium account address');
    return decoded.slice(1);
}

/** The exact bytes the agent's key signs to bind itself to the owner's account. */
export function canonicalMessage(input: CanonicalInput): Uint8Array {
    const genesis = fromHex(input.genesisHash, 'the genesis hash');
    if (genesis.length !== HASH_BYTES) throw new Error('a genesis hash is 32 bytes');
    const parts: Uint8Array[] = [
        new TextEncoder().encode(PREFIX),
        accountBytes(input.account),
        u64(input.contract.index),
        u64(input.contract.subindex),
        genesis,
        ...text(input.namespace),
        ...text(input.namespace),
        ...text(input.keyType),
        ...withLength(fromHex(input.publicKeyHex, 'the public key')),
        ...text(input.proofScheme),
    ];
    const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
}
