// The bytes of Playdeck Market's escrow (contracts/concordium/escrow, contract `playdeck_escrow`), written and read by
// hand for the escrow scripts. Layout as concordium-std serializes it, integers little-endian:
//   AccountAddress 32 bytes · Amount u64 micro CCD · Timestamp u64 ms · String u32 length + UTF-8 · enum u8 tag
// The contract's test `wire_format_is_what_the_gateway_reads` pins the same bytes that escrow-codec.test.mjs checks.
import { AccountAddress } from '@concordium/web-sdk';

export const CONTRACT_NAME = 'playdeck_escrow';
/** The listing id the contract keeps is at most this many bytes. */
export const MAX_LISTING_BYTES = 64;
const STATES = ['funded', 'released', 'refunded'];
/** EscrowError, in order: the reject code is minus the position, starting at -1. */
export const ERRORS = [
    'NotBuyer',
    'NotSeller',
    'NotFunded',
    'TooEarly',
    'ZeroAmount',
    'BadDeadline',
    'SameParty',
    'ListingTooLong',
    'OnlyAccounts',
    'NotFound',
    'TooMany',
    'ParseParams',
    'LogFailed',
    'TransferFailed',
    'IdOverflow',
];

/** The contract's name for a reject code, or the code itself when it is not one of the contract's. */
export function errorName(code) {
    return ERRORS[-code - 1] ?? String(code);
}

function u64(value) {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(BigInt(value));
    return bytes;
}

function text(value) {
    const utf8 = Buffer.from(value, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32LE(utf8.length);
    return Buffer.concat([length, utf8]);
}

/** The parameter of `open`, as hex. Throws on a listing the contract would refuse for length. */
export function openParameterHex({ seller, listing, deadlineMs }) {
    if (Buffer.byteLength(listing, 'utf8') > MAX_LISTING_BYTES) throw new Error(`the listing id is longer than ${MAX_LISTING_BYTES} bytes`);
    const sellerBytes = Buffer.from(AccountAddress.toBuffer(AccountAddress.fromBase58(seller)));
    return Buffer.concat([sellerBytes, text(listing), u64(deadlineMs)]).toString('hex');
}

/** The parameter of `release`, `refund` and `view`: one deal id, as hex. */
export function idParameterHex(id) {
    return u64(id).toString('hex');
}

function reader(hex) {
    const bytes = Buffer.from(hex, 'hex');
    let at = 0;
    const take = (count) => {
        if (at + count > bytes.length) throw new Error('the escrow value ended early');
        const taken = bytes.subarray(at, at + count);
        at += count;
        return taken;
    };
    return {
        u8: () => take(1).readUInt8(0),
        u64: () => take(8).readBigUInt64LE(0),
        account: () => AccountAddress.toBase58(AccountAddress.fromBuffer(Uint8Array.from(take(32)).buffer)),
        text: () => new TextDecoder('utf-8', { fatal: true }).decode(take(take(4).readUInt32LE(0))),
        end: () => {
            if (at !== bytes.length) throw new Error('the escrow value has bytes left over');
        },
    };
}

/** A DealView as `view` returns it. */
export function decodeDealView(hex) {
    const read = reader(hex);
    const deal = {
        id: read.u64().toString(),
        buyer: read.account(),
        seller: read.account(),
        amount_micro_ccd: read.u64().toString(),
        listing: read.text(),
        deadline: Number(read.u64()),
        state: STATES[read.u8()],
    };
    read.end();
    if (deal.state === undefined) throw new Error('unknown deal state');
    return deal;
}

/** One event the escrow logged. */
export function decodeEvent(hex) {
    const read = reader(hex);
    const tag = read.u8();
    const head = { id: read.u64().toString(), buyer: read.account(), seller: read.account(), amount_micro_ccd: read.u64().toString() };
    let event;
    if (tag === 0) event = { type: 'opened', ...head, listing: read.text(), deadline: Number(read.u64()) };
    else if (tag === 1) event = { type: 'released', ...head };
    else if (tag === 2) event = { type: 'refunded', ...head, by: read.account() };
    else throw new Error('unknown escrow event');
    read.end();
    return event;
}

/** A testnet wallet export, read from a path. Refuses anything else. Returns the text and the account; prints nothing. */
export async function testnetExport(path) {
    const { readFile } = await import('node:fs/promises');
    const text = await readFile(path, 'utf8');
    const parsed = JSON.parse(text);
    if (parsed.environment !== 'testnet' || typeof parsed.value?.address !== 'string') throw new Error('the wallet export is not a testnet account');
    return { text, account: parsed.value.address };
}

/** Reads `--name value` pairs and bare words from the command line. */
export function argumentsOf(argv) {
    const named = {};
    const words = [];
    for (let i = 0; i < argv.length; i += 1) {
        const word = argv[i];
        if (word.startsWith('--')) {
            const value = argv[i + 1];
            if (value === undefined || value.startsWith('--')) throw new Error(`${word} needs a value`);
            named[word.slice(2)] = value;
            i += 1;
        } else {
            words.push(word);
        }
    }
    return { named, words };
}

// Matches an instance as written on the command line: "<index>,<subindex>".
const INSTANCE = /^([0-9]+),([0-9]+)$/;

/** The escrow instance named on the command line. */
export function instanceOf(value) {
    const match = INSTANCE.exec(value ?? '');
    if (match === null) throw new Error('--contract must be "<index>,<subindex>", for example 13001,0');
    return { index: BigInt(match[1]), subindex: BigInt(match[2]) };
}
