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

import { NODE_PORT, NODE_URL } from './concordium';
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
//   * the energy, and with it the fee, is under a cap; each sender gets a few a day, and all senders together a
//     few hundred, so a stranger cannot drain the sponsor's account. The day's counts are kept in the gate's log
//     store (store.ts: a file on a server, the gate_log table on the hosted gate), so a restart does not reset them.
//     Revokes are counted on a budget of their own: see REVOKE_CALLS.
// What the call does is checked by the contract when it runs; the sponsor's checks only bound what it pays for.

/** The registries whose owner calls are sponsored, and the entrypoints of each. Nothing else is co-signed. */
export const SPONSORED_CALLS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
    ['12801,0', new Set(['CIS-8.registerExternalKey', 'CIS-8.revoke'])],
    ['12802,0', new Set(['CIS-8004.register', 'CIS-8004.setAgentURI', 'CIS-8004.setMetadata', 'CIS-8004.setAgentWallet', 'CIS-8004.revoke'])],
]);

/**
 * The owner's off switches: revoking the key binding (CIS-8) and the agent entry (CIS-8004). They are counted on a
 * budget of their own, apart from every other call, because neither an owner who has spent their free calls nor a
 * day on which all senders together have may keep an agent running that its owner wants stopped; and no number of
 * revokes uses up anyone's free calls. Every other check still holds for them: the allow-list above (a revoke counts
 * as one only on its own registry), the energy cap, the sender checks and the dry run.
 *
 * When the count log cannot be read or written, a revoke is co-signed uncounted while every other call is refused:
 * the off switch beats the budget. A log that does not answer is the gate's failure, never the owner's, and the
 * budget guards against a sender looping revokes, which no sender can use an unreadable log to do on purpose.
 */
export const REVOKE_CALLS: ReadonlySet<string> = new Set(['CIS-8.revoke', 'CIS-8004.revoke']);

/**
 * Sponsored revokes per sender account per UTC day. A real owner needs one or two (the entry, then the key binding).
 * The cap exists because it cannot be confirmed that a registry refuses to revoke what is already revoked: if one
 * does not, a sender could revoke again and again, each with a fresh nonce, at the sponsor's cost, and a sponsor
 * account run dry would stop everyone's sponsored calls.
 */
export const REVOKES_PER_SENDER = 5;
/** Sponsored revokes per UTC day for all senders together. */
export const REVOKES_TOTAL = 200;

/**
 * The most execution energy one sponsored call may ask for. Registry calls use a few thousand; this bounds the fee
 * of one call to well under one CCD at testnet's energy rate.
 */
export const MAX_SPONSORED_ENERGY = 30_000n;
/** Sponsored calls per sender account per UTC day. Linking takes three, a card change or a switch-off one more. */
export const DAILY_PER_SENDER = 10;
/** Sponsored calls per UTC day for all senders together. */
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

/** The budgets a day's sponsored calls are counted on: owner calls, and revokes apart from them. */
type Budget = 'call' | 'revoke';

/** How many calls of one budget are sponsored a day, per sender and for all senders together. */
export interface DailyLimit {
    perSender: number;
    total: number;
}

/** The day's limits on owner calls; on revokes, REVOKES_PER_SENDER and REVOKES_TOTAL unless `revokes` says otherwise. */
export interface SponsorLimits extends DailyLimit {
    revokes?: DailyLimit;
}

/**
 * One line of a day's log: a call co-signed for `sender` (1), or a slot given back because signing failed (-1). A
 * revoke's line says so in `budget`. A line without it counts against owner calls, as every line written before
 * revokes had a budget of their own does.
 */
interface CountLine {
    day: string;
    sender: string;
    taken: 1 | -1;
    at: string;
    budget?: 'revoke';
}

interface Counts {
    perSender: Map<string, number>;
    total: number;
}

const noCounts = (): Record<Budget, Counts> => ({ call: { perSender: new Map(), total: 0 }, revoke: { perSender: new Map(), total: 0 } });

function add(counts: Counts, sender: string, taken: number): void {
    counts.perSender.set(sender, (counts.perSender.get(sender) ?? 0) + taken);
    counts.total += taken;
}

/** One registry call to co-sign, as the API passes it on from the registry service's builder. */
export interface SponsorCall {
    sender: string;
    contract: { index: bigint; subindex: bigint };
    receiveName: string;
    parameterHex: string;
    energy: bigint;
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
    if (typeof sender !== 'string' || call === null || address === null) return 'the request names no sender or no call';
    const index = String(address['index']);
    const subindex = String(address['subindex']);
    const energy = String(call['suggested_energy']);
    const receiveName = call['receive_name'];
    const parameterHex = call['parameter_hex'];
    if (!DIGITS.test(index) || !DIGITS.test(subindex) || !DIGITS.test(energy)) return 'the call has no contract address or energy';
    if (typeof receiveName !== 'string' || typeof parameterHex !== 'string' || !PARAMETER_HEX.test(parameterHex)) return 'the call has no entrypoint or parameter';
    if (fields['network'] !== undefined && fields['network'] !== 'testnet') return 'only Concordium testnet calls are sponsored';
    return { sender, contract: { index: BigInt(index), subindex: BigInt(subindex) }, receiveName, parameterHex, energy: BigInt(energy) };
}

export class Sponsor {
    private day = '';
    private counts = noCounts();
    private readonly limitOf: Record<Budget, DailyLimit>;
    // Counting and recording a slot run one at a time, so two calls cannot both take the last one. The hosted gate
    // runs as a single instance (max_instances 1), so one process holds every count there is.
    private queue: Promise<unknown> = Promise.resolve();

    constructor(
        readonly account: string,
        private readonly signer: AccountSigner,
        private readonly node: SponsorNode,
        private readonly now: () => number = Date.now,
        limits: SponsorLimits = { perSender: DAILY_PER_SENDER, total: DAILY_TOTAL },
        private readonly record: SponsorRecord = { store: logStore(), file: sponsoredFile() }
    ) {
        this.limitOf = {
            call: { perSender: limits.perSender, total: limits.total },
            revoke: limits.revokes ?? { perSender: REVOKES_PER_SENDER, total: REVOKES_TOTAL },
        };
    }

    /**
     * A sponsor whose account is the one in a wallet export, named as a file or given as its text. Only a testnet
     * account is accepted, as for the facilitator: this build has no reason to spend real funds. The day's counts
     * are read at start; if the log cannot be read then, they are read again on the first call. Until they can be,
     * every call but a revoke is refused.
     */
    static async fromExport(exportFile: string, node: SponsorNode = nodeOf(new ConcordiumGRPCWebClient(NODE_URL, NODE_PORT))): Promise<Sponsor> {
        const text = await walletExport(exportFile);
        const parsed = JSON.parse(text) as { environment?: string; value?: { address?: string } };
        if (parsed.environment !== 'testnet' || typeof parsed.value?.address !== 'string') {
            throw new Error('the wallet export for sponsoring is not a testnet account');
        }
        const sponsor = new Sponsor(parsed.value.address, buildAccountSigner(parseWallet(text)), node);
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
            if (typeof line.sender !== 'string' || (line.taken !== 1 && line.taken !== -1) || (line.budget !== undefined && line.budget !== 'revoke')) {
                throw new Error(`a line of ${this.logName(day)} is not a count`);
            }
            add(counts[line.budget ?? 'call'], line.sender, line.taken);
        }
        this.day = day;
        this.counts = counts;
        return day;
    }

    private overLimit(sender: string, budget: Budget): Sponsored | null {
        const limit = this.limitOf[budget];
        const counts = this.counts[budget];
        const what = budget === 'revoke' ? 'revokes' : 'transactions';
        if ((counts.perSender.get(sender) ?? 0) >= limit.perSender) return refuse(429, `this account has had ${limit.perSender} free ${what} today; send it unsponsored or try tomorrow`);
        if (counts.total >= limit.total) return refuse(429, `Playdeck has paid for all the ${what} it pays for today; send it unsponsored or try tomorrow`);
        return null;
    }

    private async write(day: string, sender: string, taken: 1 | -1, budget: Budget): Promise<void> {
        const line: CountLine = { day, sender, taken, at: new Date(this.now()).toISOString(), ...(budget === 'revoke' ? { budget } : {}) };
        await this.record.store.append(this.logName(day), JSON.stringify(line));
        if (day !== this.day) return;
        add(this.counts[budget], sender, taken);
    }

    /** Take one of today's slots on `budget` for `sender`: counted in the log first, so nothing is co-signed uncounted. */
    private take(sender: string, budget: Budget): Promise<{ day: string } | Sponsored> {
        return this.exclusive(async () => {
            const day = await this.today();
            const over = this.overLimit(sender, budget);
            if (over !== null) return over;
            await this.write(day, sender, 1, budget);
            return { day };
        });
    }

    /** Check one call and co-sign it as sponsor, or say why not. Nothing is sent to the chain here. */
    async sponsor(call: SponsorCall): Promise<Sponsored> {
        const allowed = SPONSORED_CALLS.get(`${call.contract.index},${call.contract.subindex}`);
        if (allowed === undefined) return refuse(403, 'only calls to the Concordium Key Registry and Agent Registry are sponsored');
        if (!allowed.has(call.receiveName)) return refuse(403, `${call.receiveName} is not an owner call that is sponsored`);
        if (call.energy <= 0n || call.energy > MAX_SPONSORED_ENERGY) return refuse(403, `a sponsored call may use at most ${MAX_SPONSORED_ENERGY} energy`);
        let sender: AccountAddress.Type;
        try {
            sender = AccountAddress.fromBase58(call.sender);
        } catch {
            // The SDK throws on a malformed address; the reason given is the same for every malformed one.
            return refuse(400, 'the sender is not a Concordium account address');
        }
        if (call.sender === this.account) return refuse(403, 'the sponsor does not sponsor its own calls');
        // The allow-list above already tied the entrypoint to its own registry, so this names a revoke there.
        const budget: Budget = REVOKE_CALLS.has(call.receiveName) ? 'revoke' : 'call';
        const early = await this.refusedByCount(call.sender, budget);
        if (early !== null) return early;

        let nonce: bigint;
        let tried: DryRun;
        try {
            [nonce, tried] = await Promise.all([this.node.nextNonce(sender), this.node.dryRun(call)]);
        } catch {
            // Without the node nothing is co-signed on a guess.
            return refuse(503, 'the Concordium node could not be reached to check the call');
        }
        if (!tried.ok) return refuse(403, `the registry would refuse this call: ${tried.reason}`);
        if (tried.usedEnergy > call.energy) return refuse(403, 'the call needs more energy than it asks for');

        const expiry = TransactionExpiry.fromDate(new Date(this.now() + CALL_LIFETIME_MS));
        const signable = Transaction.updateContract(
            {
                amount: CcdAmount.zero(),
                address: ContractAddress.create(call.contract.index, call.contract.subindex),
                receiveName: ReceiveName.fromString(call.receiveName),
                message: Parameter.fromHexString(call.parameterHex),
            },
            Energy.create(call.energy)
        )
            .addMetadata({ sender, nonce: SequenceNumber.create(nonce), expiry })
            .addSponsor(AccountAddress.fromBase58(this.account))
            .build();
        const slot = await this.slotFor(call.sender, budget);
        if (slot !== null && 'ok' in slot) return slot;
        let signed: Awaited<ReturnType<typeof Transaction.sponsor>>;
        try {
            signed = await Transaction.sponsor(signable, this.signer);
        } catch (cause) {
            // Nothing was co-signed, so the slot is given back. If that cannot be written it stays taken: a count too
            // high only ever refuses, never pays.
            if (slot !== null) {
                await this.exclusive(() => this.write(slot.day, call.sender, -1, budget)).catch((failed: unknown) => {
                    console.error('a sponsored slot could not be given back:', failed instanceof Error ? failed.message : failed);
                });
            }
            throw cause;
        }
        return this.answer(signed, expiry);
    }

    /**
     * The refusal for a sender over today's limits on `budget`, or null when they have room. Checked before the node
     * is asked as well as when the slot is taken, so a sender over its limit costs no call to the node.
     */
    private async refusedByCount(sender: string, budget: Budget): Promise<Sponsored | null> {
        try {
            return await this.exclusive(async () => {
                await this.today();
                return this.overLimit(sender, budget);
            });
        } catch (cause) {
            // The off switch beats the budget (REVOKE_CALLS): a revoke goes on without today's counts.
            if (budget === 'revoke') {
                console.error("a revoke goes on although today's sponsored calls could not be read:", cause instanceof Error ? cause.message : cause);
                return null;
            }
            // Without today's counts the limits cannot be applied, so nothing is co-signed.
            return refuse(503, UNCOUNTED);
        }
    }

    /**
     * One of today's slots on `budget` for `sender`, the refusal when there is none left, or null for a revoke
     * co-signed uncounted because the slot could not be written down.
     */
    private async slotFor(sender: string, budget: Budget): Promise<{ day: string } | Sponsored | null> {
        try {
            return await this.take(sender, budget);
        } catch (cause) {
            // Co-signing an owner call anyway would pay for a call the limits never saw.
            if (budget === 'call') return refuse(503, UNCOUNTED);
            // The off switch beats the budget (REVOKE_CALLS).
            console.error('a revoke is co-signed uncounted, its slot could not be written down:', cause instanceof Error ? cause.message : cause);
            return null;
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
                energy: Energy.create(call.energy),
            });
            if (result.tag === 'success') return { ok: true, usedEnergy: result.usedEnergy.value };
            // The SDK gives null for a reject reason it cannot name.
            return { ok: false, reason: result.reason?.tag ?? 'no reason given' };
        },
    };
}
