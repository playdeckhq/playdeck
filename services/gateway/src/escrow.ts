import {
    AccountAddress,
    ContractAddress,
    ContractEvent,
    Energy,
    Parameter,
    ReceiveName,
    ReturnValue,
    TransactionHash,
    TransactionEventTag,
    RejectReasonTag,
    TransactionStatusEnum,
    TransactionSummaryType,
    isRejectTransaction,
    isUpdateContractSummary,
    type ConcordiumGRPCWebClient,
} from '@concordium/web-sdk';

// Reads Playdeck Market's escrow contract (contracts/concordium/escrow, contract `playdeck_escrow`) for the API: one
// deal by id, and what one transaction did to the escrow. The API uses these to confirm an open, a delivery, a
// rejection, a release, a claim or a refund a wallet sent before it moves a deal on.
//
// The contract's values are read by hand, not through its embedded schema: the layout is small and fixed, and the
// contract's own test `wire_format_is_what_the_gateway_reads` pins the same bytes the tests here decode.
// Layout (concordium-std serialization, integers little-endian):
//   AccountAddress 32 bytes · Amount u64 micro CCD · Timestamp u64 ms · String u32 length + UTF-8 · enum u8 tag
//   HashSha2256 32 bytes · Option<T> u8 (0 None, 1 Some) then T when Some
//   DealView = id u64, buyer, seller, amount, listing String, deadline, state u8 (Funded 0, Released 1, Refunded 2,
//              Delivered 3, Disputed 4), delivered_at Option<Timestamp>, delivery Option<HashSha2256>,
//              disputed_once bool (u8 0 or 1)
//   Event    = tag u8 (Opened 0, Released 1, Refunded 2, Delivered 3, Disputed 4), then
//              Opened:    id, buyer, seller, amount, listing, deadline
//              Released:  id, buyer, seller, amount, by (the buyer releasing, or the seller claiming)
//              Refunded:  id, buyer, seller, amount, by (the seller, or the buyer)
//              Delivered: id, seller, hash, at
//              Disputed:  id, by (the buyer)

export const ESCROW_CONTRACT_NAME = 'playdeck_escrow';
/** The escrow's entrypoints whose fee the sponsor may pay. Only `open` carries CCD: the buyer's own money. */
export const ESCROW_CALLS = ['open', 'deliver', 'reject', 'release', 'claim', 'refund'].map((name) => `${ESCROW_CONTRACT_NAME}.${name}`);
export const ESCROW_PAYABLE_CALL = `${ESCROW_CONTRACT_NAME}.open`;

/** The contract's reject code for an id with no deal (EscrowError::NotFound, tenth in the list). */
const NOT_FOUND_CODE = -10;
/** A view reads one deal of a few hundred bytes; this is far above what it uses. */
const VIEW_ENERGY = 30_000n;
const ACCOUNT_BYTES = 32;
const HASH_BYTES = 32;
/** In the contract's tag order: the position is the tag. */
const STATES = ['funded', 'released', 'refunded', 'delivered', 'disputed'] as const;

export type DealState = (typeof STATES)[number];

export interface EscrowAddress {
    index: bigint;
    subindex: bigint;
}

/** A deal as the reader route answers it. Amounts are strings of micro CCD; the deadline is in milliseconds. */
export interface EscrowDeal {
    id: string;
    buyer: string;
    seller: string;
    amount_micro_ccd: string;
    listing: string;
    deadline: number;
    state: DealState;
    /** When the latest file was delivered, in milliseconds; null before any delivery. */
    delivered_at: number | null;
    /** The SHA-256 of the latest delivered file, as lower-case hex; null before any delivery. */
    delivery: string | null;
    /** The buyer rejected a delivery at least once. Never goes back to false; while true the seller cannot claim. */
    disputed_once: boolean;
}

export type EscrowEvent =
    | ({ type: 'opened' } & Omit<EscrowDeal, 'state' | 'delivered_at' | 'delivery' | 'disputed_once'>)
    | { type: 'released'; id: string; buyer: string; seller: string; amount_micro_ccd: string; by: string }
    | { type: 'refunded'; id: string; buyer: string; seller: string; amount_micro_ccd: string; by: string }
    | { type: 'delivered'; id: string; seller: string; hash: string; at: number }
    | { type: 'disputed'; id: string; by: string };

// Matches an escrow instance as a setting names it: "<index>,<subindex>", for example "13001,0".
const CONTRACT_SETTING = /^([0-9]{1,20}),([0-9]{1,20})$/;

/** The escrow instance a setting names, or undefined when the setting is empty (the escrow is off). Throws on a malformed one. */
export function escrowAddressFrom(setting: string | undefined): EscrowAddress | undefined {
    if (setting === undefined || setting.trim() === '') return undefined;
    const match = CONTRACT_SETTING.exec(setting.trim());
    if (match === null || match[1] === undefined || match[2] === undefined) throw new Error('ESCROW_CONTRACT must be "<index>,<subindex>", for example "13001,0"');
    return { index: BigInt(match[1]), subindex: BigInt(match[2]) };
}

export const escrowKey = (address: EscrowAddress): string => `${address.index},${address.subindex}`;

/** Reads the fixed layout above. Every read checks there are enough bytes left; anything else is a malformed value. */
class Reader {
    private at = 0;

    constructor(private readonly bytes: Uint8Array) {}

    private take(count: number): Uint8Array {
        if (this.at + count > this.bytes.length) throw new Error('the escrow value ended early');
        const taken = this.bytes.subarray(this.at, this.at + count);
        this.at += count;
        return taken;
    }

    u8(): number {
        return this.take(1)[0] ?? 0;
    }

    u64(): bigint {
        return Buffer.from(this.take(8)).readBigUInt64LE(0);
    }

    account(): string {
        return AccountAddress.toBase58(AccountAddress.fromBuffer(new Uint8Array(this.take(ACCOUNT_BYTES)).buffer));
    }

    hash(): string {
        return Buffer.from(this.take(HASH_BYTES)).toString('hex');
    }

    bool(): boolean {
        const byte = this.u8();
        if (byte === 0) return false;
        if (byte === 1) return true;
        throw new Error('the escrow value has a bool that is neither 0 nor 1');
    }

    option<T>(value: () => T): T | null {
        const tag = this.u8();
        if (tag === 0) return null;
        if (tag === 1) return value();
        throw new Error('the escrow value has an option that is neither none nor some');
    }

    text(): string {
        const length = Buffer.from(this.take(4)).readUInt32LE(0);
        return new TextDecoder('utf-8', { fatal: true }).decode(this.take(length));
    }

    end(): void {
        if (this.at !== this.bytes.length) throw new Error('the escrow value has bytes left over');
    }
}

function fromHex(hex: string): Uint8Array {
    if (!/^(?:[0-9a-f]{2})*$/i.test(hex)) throw new Error('not hex');
    return Uint8Array.from(Buffer.from(hex, 'hex'));
}

/** The parameter of `view`, `reject`, `release`, `claim` and `refund`: one deal id. */
export function idParameterHex(id: bigint): string {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(id);
    return bytes.toString('hex');
}

/** A `DealView` as `view` returns it. Throws on bytes that are not one. */
export function decodeDealView(hex: string): EscrowDeal {
    const read = new Reader(fromHex(hex));
    const id = read.u64();
    const buyer = read.account();
    const seller = read.account();
    const amount = read.u64();
    const listing = read.text();
    const deadline = read.u64();
    const state = STATES[read.u8()];
    if (state === undefined) throw new Error('the escrow named a deal state this gateway does not know');
    const deliveredAt = read.option(() => Number(read.u64()));
    const delivery = read.option(() => read.hash());
    const disputedOnce = read.bool();
    read.end();
    return {
        id: id.toString(),
        buyer,
        seller,
        amount_micro_ccd: amount.toString(),
        listing,
        deadline: Number(deadline),
        state,
        delivered_at: deliveredAt,
        delivery,
        disputed_once: disputedOnce,
    };
}

/** One event the escrow logged. Throws on bytes that are not one. */
export function decodeEscrowEvent(hex: string): EscrowEvent {
    const read = new Reader(fromHex(hex));
    const tag = read.u8();
    if (tag > 4) throw new Error('the escrow logged an event this gateway does not know');
    const id = read.u64().toString();
    let event: EscrowEvent;
    if (tag === 4) {
        event = { type: 'disputed', id, by: read.account() };
    } else if (tag === 3) {
        event = { type: 'delivered', id, seller: read.account(), hash: read.hash(), at: Number(read.u64()) };
    } else {
        const buyer = read.account();
        const seller = read.account();
        const amount = read.u64().toString();
        if (tag === 0) {
            const listing = read.text();
            const deadline = Number(read.u64());
            event = { type: 'opened', id, buyer, seller, amount_micro_ccd: amount, listing, deadline };
        } else {
            event = { type: tag === 1 ? 'released' : 'refunded', id, buyer, seller, amount_micro_ccd: amount, by: read.account() };
        }
    }
    read.end();
    return event;
}

/** What a node says about one transaction, as far as the escrow reader cares. Null when the node does not know it. */
export type EscrowTransaction =
    | { status: 'pending' }
    | { status: 'failed'; reason: string }
    | {
          status: 'finalized';
          sender: string | null;
          /** Every contract event the transaction logged, with the instance that logged it. */
          events: { contract: string; hex: string }[];
      };

/** The node, as far as the escrow reader needs it. Tests pass their own. */
export interface EscrowNode {
    view(contract: EscrowAddress, id: bigint): Promise<{ found: true; hex: string } | { found: false }>;
    transaction(hash: string): Promise<EscrowTransaction | null>;
}

/** The answer of the transaction route: only events the configured escrow logged, decoded. */
export function escrowTransactionAnswer(said: EscrowTransaction, contract: EscrowAddress): { status: 'pending' | 'finalized' | 'failed'; sender?: string | null; reason?: string; events: EscrowEvent[] } {
    if (said.status === 'pending') return { status: 'pending', events: [] };
    if (said.status === 'failed') return { status: 'failed', reason: said.reason, events: [] };
    // Another contract can log bytes that look like these. Only the escrow's own count.
    const events = said.events.filter((event) => event.contract === escrowKey(contract)).map((event) => decodeEscrowEvent(event.hex));
    return { status: 'finalized', sender: said.sender, events };
}

/** gRPC's "not found", as the web client reports it for a transaction hash the node has never seen. */
function isNotFound(cause: unknown): boolean {
    return typeof cause === 'object' && cause !== null && 'code' in cause && (cause.code === 'NOT_FOUND' || cause.code === 5);
}

/** The escrow reader's view of a gRPC client. */
export function escrowNodeOf(client: ConcordiumGRPCWebClient): EscrowNode {
    return {
        async view(contract, id) {
            const result = await client.invokeContract({
                contract: ContractAddress.create(contract.index, contract.subindex),
                method: ReceiveName.fromString(`${ESCROW_CONTRACT_NAME}.view`),
                parameter: Parameter.fromHexString(idParameterHex(id)),
                energy: Energy.create(VIEW_ENERGY),
            });
            if (result.tag === 'success') {
                if (result.returnValue === undefined) throw new Error('the escrow returned nothing from view');
                return { found: true, hex: ReturnValue.toHexString(result.returnValue) };
            }
            if (result.reason?.tag === RejectReasonTag.RejectedReceive && result.reason.rejectReason === NOT_FOUND_CODE) return { found: false };
            throw new Error(`the escrow refused view: ${result.reason?.tag ?? 'no reason given'}`);
        },
        async transaction(hash) {
            let status: Awaited<ReturnType<ConcordiumGRPCWebClient['getBlockItemStatus']>>;
            try {
                status = await client.getBlockItemStatus(TransactionHash.fromHexString(hash));
            } catch (cause) {
                if (isNotFound(cause)) return null;
                throw cause;
            }
            // Committed is not yet final: a block can still be dropped. The API waits for finalized.
            if (status.status !== TransactionStatusEnum.Finalized) return { status: 'pending' };
            const summary = status.outcome.summary;
            // Null when the node speaks a newer protocol than this SDK reads. Nothing is confirmed on a guess.
            if (summary === null) throw new Error('the node answered a transaction summary this gateway cannot read');
            if (summary.type !== TransactionSummaryType.AccountTransaction) return { status: 'failed', reason: 'not an account transaction' };
            if (isRejectTransaction(summary)) {
                const reason = summary.rejectReason;
                const code = reason?.tag === RejectReasonTag.RejectedReceive ? ` ${reason.rejectReason}` : '';
                return { status: 'failed', reason: `${reason?.tag ?? 'rejected'}${code}` };
            }
            const sender = AccountAddress.toBase58(summary.sender);
            if (!isUpdateContractSummary(summary)) return { status: 'finalized', sender, events: [] };
            // A contract that pays out is interrupted by the transfer: what it logged before it arrives in the
            // Interrupted entry, the rest in Updated. `release`, `claim` and `refund` log before they pay, so both are
            // read.
            const events = summary.events.flatMap((event) =>
                event !== null && (event.tag === TransactionEventTag.Updated || event.tag === TransactionEventTag.Interrupted)
                    ? event.events.map((logged) => ({ contract: `${event.address.index},${event.address.subindex}`, hex: ContractEvent.toHexString(logged) }))
                    : []
            );
            return { status: 'finalized', sender, events };
        },
    };
}
