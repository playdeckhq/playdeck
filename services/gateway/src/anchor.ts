
import { chainHolds, parseReceipts, type ChainedLine } from './receipts';
import { logStore } from './store';

// The receipt file proves its own order: each line names the one before it. What it cannot prove alone is that
// the whole file was not rewritten from some point on. An anchor closes that gap. The newest hash, and how many
// receipts stand behind it, are written into a Concordium transaction. Anyone holding the file can then check
// that it still leads to the hash that went on chain at that time.

/** Where anchors are written and read back. The real one is Concordium testnet. Tests pass their own. */
export interface AnchorChain {
    /** Writes the bytes into a transaction, waits until it is final and returns the transaction hash. */
    register(data: Uint8Array): Promise<string>;
    /** The bytes a transaction registered, or `null` when it is not a final register-data transaction. */
    registered(transaction: string): Promise<Uint8Array | null>;
}

export interface Anchor {
    at: string;
    /** The hash of the newest receipt when the anchor was made. */
    head: string;
    /** How many receipts the file held then. The head is the hash of receipt number `count`. */
    count: number;
    transaction: string;
}

export interface AnchorCheck {
    anchor: Anchor;
    /** The file still holds, at that position, the receipt whose hash was anchored. */
    inFile: boolean;
    /** The transaction on chain carries exactly this anchor. */
    onChain: boolean;
}

const FORMAT = 'playdeck-receipts-v1';

/** The exact text an anchor puts on chain: short, and readable in a block explorer. */
export function anchorText(head: string, count: number): string {
    return `${FORMAT} ${count} ${head}`;
}

/** The log's text, or nothing when there is no log yet. */
const textOf = (file: string): Promise<string> => logStore().read(file);

export async function readReceipts(file: string): Promise<ChainedLine[]> {
    return parseReceipts(await textOf(file));
}

export async function readAnchors(file: string): Promise<Anchor[]> {
    return (await textOf(file))
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as Anchor);
}

export interface AnchorOptions {
    receiptsFile: string;
    anchorsFile: string;
    chain: AnchorChain;
    /** Clock in milliseconds. Tests pass their own. */
    now?: () => number;
}

/**
 * Anchors the newest receipt, unless there is nothing new since the last anchor. Returns the anchor it made, or
 * `null` when it made none. Refuses to anchor a file whose chain is broken: an anchor says "this history stood at
 * this time", and a broken one is not a history.
 */
export async function anchorHead(options: AnchorOptions): Promise<Anchor | null> {
    const receipts = await readReceipts(options.receiptsFile);
    const newest = receipts.at(-1);
    if (newest === undefined) return null;
    if (!chainHolds(receipts)) throw new Error(`${options.receiptsFile} does not hold together, so it is not anchored`);

    const anchors = await readAnchors(options.anchorsFile);
    if (anchors.at(-1)?.head === newest.hash) return null;

    const transaction = await options.chain.register(new TextEncoder().encode(anchorText(newest.hash, receipts.length)));
    const anchor: Anchor = {
        at: new Date((options.now ?? Date.now)()).toISOString(),
        head: newest.hash,
        count: receipts.length,
        transaction,
    };
    // If this write fails the anchor is on chain all the same. The next run makes another one, which costs a
    // fee and harms nothing.
    await logStore().append(options.anchorsFile, JSON.stringify(anchor));
    return anchor;
}

/** Checks every anchor against the receipt file and against the chain. */
export async function checkAnchors(receipts: ChainedLine[], anchors: Anchor[], chain: AnchorChain): Promise<AnchorCheck[]> {
    const checks: AnchorCheck[] = [];
    for (const anchor of anchors) {
        const registered = await chain.registered(anchor.transaction);
        checks.push({
            anchor,
            inFile: receipts[anchor.count - 1]?.hash === anchor.head,
            onChain: registered !== null && new TextDecoder().decode(registered) === anchorText(anchor.head, anchor.count),
        });
    }
    return checks;
}
