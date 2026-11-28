import { createHash } from 'node:crypto';

import type { GateReceipt, ReceiptSink } from '@linkgate/gate/web';

import { logStore } from './store';

// Every decision the gate makes is written down, and each line names the one before it by hash. Change or drop a
// line and every later hash stops matching, so the file cannot be edited quietly. The newest hash is what gets
// anchored on Concordium.
//
// The same record also vouches for receipts kept elsewhere. The API keeps a receipt for each thing an owner or
// their persona decided, with its content, in its own database. It hands this record only the hash of each one
// (a "witness" line), so the hourly anchor covers those receipts too without their content ever leaving the API.

/** What the first receipt chains from: 32 zero bytes, in hex. */
export const CHAIN_START = '0'.repeat(64);

// Matches a SHA-256 in hex: exactly 64 characters, each 0 to 9 or a to f.
const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface ChainedReceipt extends GateReceipt {
    /** Hash of the line before this one, or CHAIN_START for the first. */
    prev: string;
    hash: string;
}

/** A line that vouches for a receipt the API keeps: whose it is, and its hash. */
export interface Witness {
    kind: 'witness';
    at: string;
    /** The owner the receipt belongs to, by user id. */
    subject: string;
    /** The hash of that receipt, as the API computed it. */
    digest: string;
}

export interface ChainedWitness extends Witness {
    prev: string;
    hash: string;
}

/** One line of the record: a decision of the gate, or a witness. */
export type ChainedLine = ChainedReceipt | ChainedWitness;

export function isWitness(line: ChainedLine): line is ChainedWitness {
    return 'kind' in line && line.kind === 'witness';
}

/**
 * The hash of one receipt: SHA-256 over the previous hash and the receipt's fields. The fields go in as a list in
 * a fixed order, so the hash does not depend on the order of keys in a JSON object and anyone can recompute it
 * from a line of the file.
 */
export function hashReceipt(prev: string, receipt: GateReceipt): string {
    const fields: unknown[] = [receipt.at, receipt.method, receipt.path, receipt.allowed, receipt.error, receipt.badge, receipt.ownerAccount];
    // A caller that came through an open lane adds its lane and peer at the end. A badge caller's line carries
    // neither, so it hashes exactly as every line written before there were lanes, and old records still hold.
    if (receipt.level !== undefined) fields.push(receipt.level, receipt.peer ?? null);
    // Who stood behind an Agent ID caller, and what that rested on, is part of what the line says, so the hash
    // covers it: none of it can be changed in the file afterwards. A line without it hashes as before.
    if (receipt.person !== undefined) fields.push(receipt.person.owner, receipt.person.key, receipt.person.chain, receipt.person.ledger, receipt.person.restsOn);
    // The digest of the request the caller signed ties this line to the exact bytes its key signed, and the owner's
    // receipt names the same digest; covered by the hash, it cannot be swapped in the file once anchored. It goes in
    // last, as one more field, so a line without it hashes as before.
    if (receipt.requestDigest !== undefined) fields.push(receipt.requestDigest);
    return createHash('sha256').update(prev).update(JSON.stringify(fields)).digest('hex');
}

/**
 * The hash of a witness line. Its list of fields starts with the word "witness", which a gate receipt's list never
 * does (that one starts with a time), so a line of one kind cannot be passed off as the other.
 */
export function hashWitness(prev: string, witness: Witness): string {
    const fields = ['witness', witness.at, witness.subject, witness.digest];
    return createHash('sha256').update(prev).update(JSON.stringify(fields)).digest('hex');
}

function hashLine(prev: string, line: ChainedLine): string {
    return isWitness(line) ? hashWitness(prev, line) : hashReceipt(prev, line);
}

/** True when every line chains from the one before it and carries the hash of its own content. */
export function chainHolds(lines: ChainedLine[]): boolean {
    let prev = CHAIN_START;
    for (const line of lines) {
        if (line.prev !== prev || line.hash !== hashLine(prev, line)) return false;
        prev = line.hash;
    }
    return true;
}

export function parseReceipts(text: string): ChainedLine[] {
    return text
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as ChainedLine);
}

async function lastHash(file: string): Promise<string> {
    const last = parseReceipts(await logStore().read(file)).at(-1);
    if (last === undefined) return CHAIN_START;
    if (!SHA256_HEX.test(last.hash)) throw new Error(`the last line of ${file} carries no receipt hash`);
    return last.hash;
}

/** Receipts appended to a log, one JSON object per line. The log is a file, or a table where there is no disk. */
export class FileReceipts implements ReceiptSink {
    /** The hash the next receipt chains from. It always resolves: a failed write leaves it where it was. */
    private head: Promise<string>;

    private constructor(
        private readonly file: string,
        head: string
    ) {
        this.head = Promise.resolve(head);
    }

    /**
     * Opens the log. Throws when it exists but does not end in a receipt: better to stop at start-up than to
     * append to something else, or to start a second chain in the same log.
     */
    static async open(file: string): Promise<FileReceipts> {
        return new FileReceipts(file, await lastHash(file));
    }

    /** Appends the line built from the hash before it, and returns the new line's hash. */
    private append(build: (prev: string) => ChainedLine): Promise<string> {
        // One at a time: requests arrive together, and each line has to name the one written before it.
        const previous = this.head;
        const written = previous.then(async (prev) => {
            const line = build(prev);
            await logStore().append(this.file, JSON.stringify(line));
            return line.hash;
        });
        // A write that failed left nothing in the file, so the next line chains from the last one that did.
        this.head = written.catch(() => previous);
        return written;
    }

    write(receipt: GateReceipt): Promise<void> {
        return this.append((prev) => ({ ...receipt, prev, hash: hashReceipt(prev, receipt) })).then(() => undefined);
    }

    /** Adds a witness line, and returns that line's hash. */
    witness(witness: Witness): Promise<string> {
        return this.append((prev) => ({ ...witness, prev, hash: hashWitness(prev, witness) }));
    }
}
