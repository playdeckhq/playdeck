import {
    AccountAddress,
    CcdAmount,
    ContractAddress,
    ConcordiumGRPCWebClient,
    Energy,
    Parameter,
    ReceiveName,
    SequenceNumber,
    Transaction,
    TransactionExpiry,
    buildAccountSigner,
    parseWallet,
    type AccountSigner,
} from '@concordium/web-sdk';

import { NODE_PORT, NODE_URL, canonicalAccount } from './concordium';
import { ESCROW_CALLS, ESCROW_PAYABLE_CALL, escrowKey, type EscrowAddress } from './escrow';
import { setting, walletExport } from './settings';
import { logStore, type LogStore } from './store';

// Sponsored owner transactions: the owner signs in their wallet and stays the sender, "and therefore the accountable
// owner"; Playdeck co-signs as sponsor and pays the fee, so the owner can hold 0 CCD (protocol-level sponsored
// transactions, Concordium protocol 10). The sponsor key is the one the x402 facilitator already loads.
//
// The sponsor builds the transaction itself from the parts of one registry call, so what it co-signs is exactly
// what it checked. It co-signs only a call that Concordium's own registries would accept as an owner act:
//   * testnet, and one of the two registries: CIS-8 <12801,0> and CIS-8004 <12802,0>;
//   * an entrypoint on the allow-list below (read from the contracts on chain, getInstanceInfo, 22 Nov 2026);
//   * a dry run on a node, invoked as the sender, succeeds within the energy asked for;
//   * the energy, and with it the fee, is under a cap; each signed-in caller gets a few a day, and all callers
//     together a few hundred, so a stranger cannot drain the sponsor's account. The day's counts are kept in the
//     gate's log store (store.ts: a file on a server, the gate_log table on the hosted gate), so a restart does not
//     reset them. Revokes are never counted: see REVOKE_CALLS.
//   * Counted per caller, never per sender: a slot is taken before the sender signs anything, and the API passes on
//     a call naming any sender while the caller's own key is not bound yet. Counted per sender, a stranger could name
//     another owner's account and spend that owner's free calls for the day. The caller is the API's keyed hash of
//     the signed-in user (sponsoring.py, _caller), so the log holds no user id.
// What the call does is checked by the contract when it runs; the sponsor's checks only bound what it pays for.
//
// Playdeck Market's escrow (contracts/concordium/escrow) is sponsored the same way once its instance is set
// (ESCROW_CONTRACT): `open`, `deliver`, `reject`, `release`, `claim` and `refund`, under the same dry run, energy cap
// and daily counts. A sponsored `open` carries the buyer's own CCD as its amount; the sponsor pays the fee only, never any of the
// amount. Whether the deal is the one the buyer agreed to is the API's check, not the sponsor's: the dry run only shows
// the contract takes it.

/** The registries whose owner calls are sponsored, and the entrypoints of each. Nothing else is co-signed. */
export const SPONSORED_CALLS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
    ['12801,0', new Set(['CIS-8.registerExternalKey', 'CIS-8.revoke'])],
    ['12802,0', new Set(['CIS-8004.register', 'CIS-8004.setAgentURI', 'CIS-8004.setMetadata', 'CIS-8004.setAgentWallet', 'CIS-8004.revoke'])],
]);

/**
 * The owner's off switches: revoking the key binding (CIS-8) and the agent entry (CIS-8004). They are outside the
 * daily counts: never refused because a count is spent, never counted, and never using up anyone's free calls. No
 * spent count may keep an agent running that its owner wants stopped, and the day's total is shared by every caller,
 * so strangers could use it up before the owner's revoke. Every other check still holds: the allow-list above (a
 * revoke counts as one only on its own registry), the energy cap, the sender checks and the dry run invoked as the
 * sender, so only a revoke the registry takes from that sender is paid.
 *
 * What bounds the sponsor's cost then: a co-signed call is paid only once its sender signs it in their own wallet,
 * of all the calls co-signed for one sender at one nonce at most one reaches the chain, and each costs at most
 * MAX_SPONSORED_ENERGY. Not confirmed: that a registry refuses to revoke what is already revoked. If one does not,
 * an owner could revoke again and again, signing each, at the sponsor's cost; the sponsor's own account history on
 * chain shows it.
 */
export const REVOKE_CALLS: ReadonlySet<string> = new Set(['CIS-8.revoke', 'CIS-8004.revoke']);

/**
 * The calls sponsored with the escrow at `escrow` added, or the registries' alone when the escrow is off. The escrow
 * is named by a setting, so a wrong setting can only ever add `open`, `deliver`, `reject`, `release`, `claim` and
 * `refund` of one instance.
 */
export function sponsoredCalls(escrow: EscrowAddress | undefined): ReadonlyMap<string, ReadonlySet<string>> {
    if (escrow === undefined) return SPONSORED_CALLS;
    const calls = new Map(SPONSORED_CALLS);
    calls.set(escrowKey(escrow), new Set(ESCROW_CALLS));
    return calls;
}

/**
 * The most execution energy one sponsored call may ask for. Registry calls use a few thousand; this bounds the fee
 * of one call to well under one CCD at testnet's energy rate.
 */
export const MAX_SPONSORED_ENERGY = 30_000n;
/**
 * The most CCD a sponsored escrow `open` may carry, in micro CCD (1,000 CCD). The amount is the buyer's own and only
 * their signature can send it; the cap keeps a mistake or a forged call from ever moving more than this at once.
 */
export const MAX_SPONSORED_AMOUNT = 1_000_000_000n;
/** Sponsored calls per signed-in caller per UTC day. Linking takes three, a card change or a switch-off one more. */
export const DAILY_PER_CALLER = 10;
/** Sponsored calls per UTC day for all callers together. */
export const DAILY_TOTAL = 300;
/** How long a co-signed call can wait for the owner's approval in the wallet before the chain refuses it. */
const CALL_LIFETIME_MS = 15 * 60 * 1000;

/** Where sponsored calls are counted: one log per UTC day, named after this with the day in it. */
export const sponsoredFile = (): string => setting('GATEWAY_SPONSORED', 'gate-sponsored.jsonl');
// Matches the file ending ".jsonl" at the end of a log name.
const JSONL_ENDING = /\.jsonl$/;
const UNCOUNTED = 'the sponsor could not count this call, so it is not sponsored; send it unsponsored or try again shortly';

/** The log the counts are kept in, and the name the day's logs are made from. */
export interface SponsorRecord {
    store: LogStore;
    file: string;
}

/** How many owner calls are sponsored a day, per caller and for all callers together. */
export interface SponsorLimits {
    perCaller: number;
    total: number;
}

/**
 * One line of a day's log: a call co-signed for `caller`, with `sender` as its sender (1), or a slot given back
 * because signing failed (-1). A line without `caller` was written while calls were counted per sender: it counts
 * towards the day's total only, since nobody can say whose free calls it used. A line with `budget` 'revoke' was
 * written while revokes were counted on a budget of their own; it counts for nothing.
 */
interface CountLine {
    day: string;
    caller?: string;
    sender: string;
    taken: 1 | -1;
    at: string;
    budget?: 'revoke';
}

interface Counts {
    perCaller: Map<string, number>;
    total: number;
}

const noCounts = (): Counts => ({ perCaller: new Map(), total: 0 });

function add(counts: Counts, caller: string | undefined, taken: number): void {
    if (caller !== undefined) counts.perCaller.set(caller, (counts.perCaller.get(caller) ?? 0) + taken);
    counts.total += taken;
}

/** One registry call to co-sign, as the API passes it on from the registry service's builder. */
export interface SponsorCall {
    /** Who asked: the API's keyed hash of the signed-in user, never the user id itself. Free calls are counted on it. */
    caller: string;
    sender: string;
    contract: { index: bigint; subindex: bigint };
    receiveName: string;
    parameterHex: string;
    energy: bigint;
    /** Micro CCD sent with the call, the sender's own. Only the escrow's `open` takes any; absent means none. */
    amount?: bigint;
}

export type DryRun = { ok: true; usedEnergy: bigint } | { ok: false; reason: string };

/** The node, as far as the sponsor needs it. Tests pass their own. */
export interface SponsorNode {
    nextNonce(sender: AccountAddress.Type): Promise<bigint>;
    dryRun(call: SponsorCall): Promise<DryRun>;
}

export type Sponsored =
    /** `transaction` is the co-signed call as Transaction.toJSONString writes it; the browser reads it back with fromJSONString. */
    | { ok: true; sponsor: string; transaction: string; expiry: string }
    | { ok: false; status: 400 | 403 | 429 | 503; reason: string };

// Matches a parameter as hex bytes: an even number of hex digits, at most the 65,535 bytes a parameter can hold.
const PARAMETER_HEX = /^(?:[0-9a-f]{2}){0,65535}$/;
// Matches a whole number written in digits.
const DIGITS = /^[0-9]{1,20}$/;
// Matches a caller as the API writes it: an HMAC-SHA256 in lower-case hex, 64 characters.
const CALLER = /^[0-9a-f]{64}$/;

function refuse(status: 400 | 403 | 429 | 503, reason: string): Sponsored {
    return { ok: false, status, reason };
}

/** The call in a request body, or the reason it is not one. */
export function parseSponsorCall(body: unknown): SponsorCall | string {
    if (typeof body !== 'object' || body === null) return 'the request is not a registry call';
    const fields = body as Record<string, unknown>;
    const call = typeof fields['call'] === 'object' && fields['call'] !== null ? (fields['call'] as Record<string, unknown>) : null;
    const address = call !== null && typeof call['contract_address'] === 'object' && call['contract_address'] !== null ? (call['contract_address'] as Record<string, unknown>) : null;
    const sender = fields['sender'];
    const caller = fields['caller'];
    // Without a caller there is nobody to count the call on; counting it on a shared one would let anyone spend it.
    if (typeof caller !== 'string' || !CALLER.test(caller)) return 'the request names no caller';
    if (typeof sender !== 'string' || call === null || address === null) return 'the request names no sender or no call';
    const index = String(address['index']);
    const subindex = String(address['subindex']);
    const energy = String(call['suggested_energy']);
    const receiveName = call['receive_name'];
    const parameterHex = call['parameter_hex'];
    if (!DIGITS.test(index) || !DIGITS.test(subindex) || !DIGITS.test(energy)) return 'the call has no contract address or energy';
    if (typeof receiveName !== 'string' || typeof parameterHex !== 'string' || !PARAMETER_HEX.test(parameterHex)) return 'the call has no entrypoint or parameter';
    if (fields['network'] !== undefined && fields['network'] !== 'testnet') return 'only Concordium testnet calls are sponsored';
    const sent = call['amount_micro_ccd'];
    if (sent !== undefined && (typeof sent !== 'string' || !DIGITS.test(sent))) return 'the call names an amount that is not a whole number of micro CCD';
    const parsed: SponsorCall = { caller, sender, contract: { index: BigInt(index), subindex: BigInt(subindex) }, receiveName, parameterHex, energy: BigInt(energy) };
    return sent === undefined ? parsed : { ...parsed, amount: BigInt(sent) };
}

export class Sponsor {
    private day = '';
    private counts = noCounts();
    // Counting and recording a slot run one at a time, so two calls cannot both take the last one. The hosted gate
    // runs as a single instance (max_instances 1), so one process holds every count there is.
    private queue: Promise<unknown> = Promise.resolve();
    /** The sponsor's own account, as every alias of it names it. */
    private readonly self: string;

    constructor(
        readonly account: string,
        private readonly signer: AccountSigner,
        private readonly node: SponsorNode,
        private readonly now: () => number = Date.now,
        private readonly limits: SponsorLimits = { perCaller: DAILY_PER_CALLER, total: DAILY_TOTAL },
        private readonly record: SponsorRecord = { store: logStore(), file: sponsoredFile() },
        /** Which contracts and entrypoints are co-signed (sponsoredCalls). */
        private readonly calls: ReadonlyMap<string, ReadonlySet<string>> = SPONSORED_CALLS
    ) {
        this.self = canonicalAccount(AccountAddress.fromBase58(account));
    }

    /**
     * A sponsor whose account is the one in a wallet export, named as a file or given as its text. Only a testnet
     * account is accepted, as for the facilitator: this build has no reason to spend real funds. The day's counts
     * are read at start; if the log cannot be read then, they are read again on the first call. Until they can be,
     * every call but a revoke is refused.
     */
    static async fromExport(
        exportFile: string,
        node: SponsorNode = nodeOf(new ConcordiumGRPCWebClient(NODE_URL, NODE_PORT)),
        calls: ReadonlyMap<string, ReadonlySet<string>> = SPONSORED_CALLS
    ): Promise<Sponsor> {
        const text = await walletExport(exportFile);
        const parsed = JSON.parse(text) as { environment?: string; value?: { address?: string } };
        if (parsed.environment !== 'testnet' || typeof parsed.value?.address !== 'string') {
            throw new Error('the wallet export for sponsoring is not a testnet account');
        }
        const sponsor = new Sponsor(parsed.value.address, buildAccountSigner(parseWallet(text)), node, Date.now, undefined, undefined, calls);
        await sponsor.load().catch((cause: unknown) => {
            console.error('the sponsored calls of today could not be read at start:', cause instanceof Error ? cause.message : cause);
        });
        return sponsor;
    }

    /** Read today's counts from the log. Throws when the log cannot be read. */
    async load(): Promise<void> {
        await this.exclusive(() => this.today());
    }

    private exclusive<T>(work: () => Promise<T>): Promise<T> {
        const run = this.queue.then(work);
        this.queue = run.catch(() => undefined);
        return run;
    }

    private logName(day: string): string {
        return `${this.record.file.replace(JSONL_ENDING, '')}-${day}.jsonl`;
    }

    /** Today's date, with the counts brought to today's: read from the log when the day is new to this process. */
    private async today(): Promise<string> {
        const day = new Date(this.now()).toISOString().slice(0, 10);
        if (day === this.day) return day;
        const counts = noCounts();
        for (const text of (await this.record.store.read(this.logName(day))).split('\n')) {
            if (text.trim() === '') continue;
            // A line that cannot be read throws, and the sponsor refuses until it can count again.
            const line = JSON.parse(text) as Partial<CountLine>;
            if (
                typeof line.sender !== 'string' ||
                (line.caller !== undefined && typeof line.caller !== 'string') ||
                (line.taken !== 1 && line.taken !== -1) ||
                (line.budget !== undefined && line.budget !== 'revoke')
            ) {
                throw new Error(`a line of ${this.logName(day)} is not a count`);
            }
            if (line.budget === 'revoke') continue;
            add(counts, line.caller, line.taken);
        }
        this.day = day;
        this.counts = counts;
        return day;
    }

    private overLimit(caller: string): Sponsored | null {
        if ((this.counts.perCaller.get(caller) ?? 0) >= this.limits.perCaller) return refuse(429, `you have had ${this.limits.perCaller} free transactions today; send it unsponsored or try tomorrow`);
        if (this.counts.total >= this.limits.total) return refuse(429, 'Playdeck has paid for all the transactions it pays for today; send it unsponsored or try tomorrow');
        return null;
    }

    private async write(day: string, call: SponsorCall, taken: 1 | -1): Promise<void> {
        const line: CountLine = { day, caller: call.caller, sender: call.sender, taken, at: new Date(this.now()).toISOString() };
        await this.record.store.append(this.logName(day), JSON.stringify(line));
        if (day !== this.day) return;
        add(this.counts, call.caller, taken);
    }

    /** Take one of today's slots for the call's caller: counted in the log first, so nothing is co-signed uncounted. */
    private take(call: SponsorCall): Promise<{ day: string } | Sponsored> {
        return this.exclusive(async () => {
            const day = await this.today();
            const over = this.overLimit(call.caller);
            if (over !== null) return over;
            await this.write(day, call, 1);
            return { day };
        });
    }

    /** Check one call and co-sign it as sponsor, or say why not. Nothing is sent to the chain here. */
    async sponsor(call: SponsorCall): Promise<Sponsored> {
        const allowed = this.calls.get(`${call.contract.index},${call.contract.subindex}`);
        if (allowed === undefined) return refuse(403, "only calls to the Concordium Key Registry and Agent Registry, and to Playdeck's escrow, are sponsored");
        if (!allowed.has(call.receiveName)) return refuse(403, `${call.receiveName} is not an owner call that is sponsored`);
        const amount = call.amount ?? 0n;
        // The allow-list tied the entrypoint to its contract, so this names the escrow's own `open`.
        if (amount !== 0n && call.receiveName !== ESCROW_PAYABLE_CALL) return refuse(403, `${call.receiveName} takes no CCD`);
        if (amount > MAX_SPONSORED_AMOUNT) return refuse(403, `a sponsored escrow payment may carry at most ${MAX_SPONSORED_AMOUNT / 1_000_000n} CCD`);
        if (call.energy <= 0n || call.energy > MAX_SPONSORED_ENERGY) return refuse(403, `a sponsored call may use at most ${MAX_SPONSORED_ENERGY} energy`);
        let sender: AccountAddress.Type;
        try {
            sender = AccountAddress.fromBase58(call.sender);
        } catch {
            // The SDK throws on a malformed address; the reason given is the same for every malformed one.
            return refuse(400, 'the sender is not a Concordium account address');
        }
        // Compared as accounts, not as strings: an alias of the sponsor is the sponsor. A call it co-signed with itself
        // as the sender would spend the sponsor's own CCD (an escrow `open`) under a signature only it would need.
        if (canonicalAccount(sender) === this.self) return refuse(403, 'the sponsor does not sponsor its own calls');
        // The allow-list above already tied the entrypoint to its own registry, so this names a revoke there: the
        // off switch is outside the counts (REVOKE_CALLS).
        const counted = !REVOKE_CALLS.has(call.receiveName);
        if (counted) {
            const early = await this.refusedByCount(call.caller);
            if (early !== null) return early;
        }

        let nonce: bigint;
        let tried: DryRun;
        try {
            [nonce, tried] = await Promise.all([this.node.nextNonce(sender), this.node.dryRun(call)]);
        } catch {
            // Without the node nothing is co-signed on a guess.
            return refuse(503, 'the Concordium node could not be reached to check the call');
        }
        if (!tried.ok) return refuse(403, `the ${ESCROW_CALLS.includes(call.receiveName) ? 'escrow' : 'registry'} would refuse this call: ${tried.reason}`);
        if (tried.usedEnergy > call.energy) return refuse(403, 'the call needs more energy than it asks for');

        const expiry = TransactionExpiry.fromDate(new Date(this.now() + CALL_LIFETIME_MS));
        const signable = Transaction.updateContract(
            {
                amount: CcdAmount.fromMicroCcd(amount),
                address: ContractAddress.create(call.contract.index, call.contract.subindex),
                receiveName: ReceiveName.fromString(call.receiveName),
                message: Parameter.fromHexString(call.parameterHex),
            },
            Energy.create(call.energy)
        )
            .addMetadata({ sender, nonce: SequenceNumber.create(nonce), expiry })
            .addSponsor(AccountAddress.fromBase58(this.account))
            .build();
        const slot = counted ? await this.slotFor(call) : null;
        if (slot !== null && 'ok' in slot) return slot;
        let signed: Awaited<ReturnType<typeof Transaction.sponsor>>;
        try {
            signed = await Transaction.sponsor(signable, this.signer);
        } catch (cause) {
            // Nothing was co-signed, so the slot is given back. If that cannot be written it stays taken: a count too
            // high only ever refuses, never pays.
            if (slot !== null) {
                await this.exclusive(() => this.write(slot.day, call, -1)).catch((failed: unknown) => {
                    console.error('a sponsored slot could not be given back:', failed instanceof Error ? failed.message : failed);
                });
            }
            throw cause;
        }
        return this.answer(signed, expiry);
    }

    /**
     * The refusal for a caller over today's limits, or null when they have room. Checked before the node is asked as
     * well as when the slot is taken, so a caller over its limit costs no call to the node.
     */
    private async refusedByCount(caller: string): Promise<Sponsored | null> {
        try {
            return await this.exclusive(async () => {
                await this.today();
                return this.overLimit(caller);
            });
        } catch (cause) {
            // Without today's counts the limits cannot be applied, so nothing is co-signed.
            console.error("an owner call is refused, today's sponsored calls could not be read:", cause instanceof Error ? cause.message : cause);
            return refuse(503, UNCOUNTED);
        }
    }

    /** One of today's slots for the call's caller, or the refusal when there is none left or it could not be written down. */
    private async slotFor(call: SponsorCall): Promise<{ day: string } | Sponsored> {
        try {
            return await this.take(call);
        } catch (cause) {
            // Co-signing an owner call anyway would pay for a call the limits never saw.
            console.error('an owner call is refused, its slot could not be written down:', cause instanceof Error ? cause.message : cause);
            return refuse(503, UNCOUNTED);
        }
    }

    private answer(signed: Awaited<ReturnType<typeof Transaction.sponsor>>, expiry: TransactionExpiry.Type): Sponsored {
        return { ok: true, sponsor: this.account, transaction: Transaction.toJSONString(signed), expiry: expiry.expiryEpochSeconds.toString() };
    }
}

/** The sponsor's view of a gRPC client. */
export function nodeOf(client: ConcordiumGRPCWebClient): SponsorNode {
    return {
        async nextNonce(sender) {
            const { nonce } = await client.getNextAccountNonce(sender);
            return nonce.value;
        },
        async dryRun(call) {
            const result = await client.invokeContract({
                contract: ContractAddress.create(call.contract.index, call.contract.subindex),
                method: ReceiveName.fromString(call.receiveName),
                parameter: Parameter.fromHexString(call.parameterHex),
                invoker: AccountAddress.fromBase58(call.sender),
                // The escrow's `open` refuses a call with no CCD, so the dry run sends what the real call will.
                amount: CcdAmount.fromMicroCcd(call.amount ?? 0n),
                energy: Energy.create(call.energy),
            });
            if (result.tag === 'success') return { ok: true, usedEnergy: result.usedEnergy.value };
            // The SDK gives null for a reject reason it cannot name.
            return { ok: false, reason: result.reason?.tag ?? 'no reason given' };
        },
    };
}
