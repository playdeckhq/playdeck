import { field } from "./http";
import { DEFAULT_TIMEOUT_MS, type ApiBinding } from "./level-source";
import { logWarning, shortId } from "./log";

/**
 * The facts an agent's public page shows, read from the API (GET /internal/agents/public, services/api/api/agent_public.py)
 * over the same service binding, key and wait as the level re-check (src/level-source.ts). Every value is checked here
 * before the page sees it: a value without the exact shape it must have is dropped, never shown, and never made into a
 * link. Links are built by the page from these checked values alone; the URLs the API sends are not used.
 */

/*
 * The host of the API's URL, as in level-source.ts: a service binding sends every request to the bound Worker whatever
 * the host says, and `.internal` never resolves publicly.
 */
const API_ORIGIN = "https://api.internal";

/* The answer is a few hundred bytes; anything near this is not the API's answer and is not parsed. */
const MAX_ANSWER_BYTES = 64 * 1024;

declare const checked: unique symbol;
/** A value that passed its check below. Only these reach a link, so a raw string from the API never can. */
type Checked<Kind extends string> = string & { readonly [checked]: Kind };
export type TransactionHash = Checked<"transaction">;
export type AccountAddress = Checked<"account">;
export type Badge = Checked<"badge">;

/* A Concordium transaction hash, and a receipt's hash: SHA-256 in lower-case hex, exactly 64 characters. */
const HEX_HASH_PATTERN = /^[0-9a-f]{64}$/;
/*
 * A Concordium account address: base58check of a version byte, 32 bytes and a 4-byte checksum, which is always 50
 * characters of the base58 alphabet (digits and letters without 0, O, I and l). The API has checked the checksum.
 */
const ACCOUNT_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{50}$/;
/* A badge: a CIS-2 token address in the same base58 alphabet, 10 to 60 characters (services/api/agent/concordium/pricing.py). */
const BADGE_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{10,60}$/;
/* An agent's number in the Agent Registry: 1 to 20 decimal digits. */
const AGENT_ID_PATTERN = /^[0-9]{1,20}$/;
/* A time exactly as the API writes it: UTC, whole seconds, "Z" (agent_public._moment). */
const TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
/* A price in the smallest part of its unit, as digits: 1 to 10 of them, so at most the API's own cap below. */
const AMOUNT_PATTERN = /^[1-9][0-9]{0,9}$/;
/* A spending limit in the smallest part of its unit: "0", or 1 to 10 digits without a leading zero. */
const LIMIT_PATTERN = /^(?:0|[1-9][0-9]{0,9})$/;

/*
 * The API's cap on a price in either unit, and on a budget: 1,000 CCD or 1,000 EUDemo, in millionths
 * (pricing.MAX_PRICE_MICRO_CCD, budgets.MAX_CAP_MICRO_CCD).
 */
const MAX_AMOUNT = 1_000_000_000n;

export function isTransactionHash(value: unknown): value is TransactionHash {
  return typeof value === "string" && HEX_HASH_PATTERN.test(value);
}

export function isAccountAddress(value: unknown): value is AccountAddress {
  return typeof value === "string" && ACCOUNT_PATTERN.test(value);
}

export function isBadge(value: unknown): value is Badge {
  return typeof value === "string" && BADGE_PATTERN.test(value);
}

export const NETWORKS = ["testnet", "mainnet"] as const;
export type Network = (typeof NETWORKS)[number];
export const FACTS = ["adult", "eu-residence", "eu-nationality"] as const;
export type Fact = (typeof FACTS)[number];
export const UNITS = ["CCD", "EUDemo"] as const;
export type Unit = (typeof UNITS)[number];
/*
 * "not_valid": Concordium's badge check did not pass. "key_not_bound": it passed, but the agent's key is bound to
 * another owner in the Key Registry (services/api/api/agent_public.py, _badge).
 */
const BADGE_STATES = ["active", "revoked", "not_valid", "key_not_bound", "unread"] as const;
export type BadgeState = (typeof BADGE_STATES)[number];
/* Whose account the agent is paid at. "other" says only that it is not the owner's (agent_public._whose). */
const WALLET_OWNERS = ["agent", "owner", "other"] as const;
export type WalletOwner = (typeof WALLET_OWNERS)[number];
/* What the receipts check found, in services/api/api/public_verify.py's own order (agent_public._receipt_verdict). */
const RECEIPT_VERDICTS = ["matches", "not_on_chain", "record_differs", "chain_broken", "not_matched"] as const;
export type ReceiptVerdict = (typeof RECEIPT_VERDICTS)[number];
/** The parts of the answer the API can name as "could not be read just now". */
const PARTS = ["checks", "badge", "owner", "facts", "wallet", "price", "spending"] as const;
export type Part = (typeof PARTS)[number];

function oneOf<T extends string>(allowed: readonly T[], value: unknown): T | null {
  return allowed.find((candidate) => candidate === value) ?? null;
}

export interface BadgeFacts {
  readonly address: Badge;
  readonly agentId: string | null;
  readonly state: BadgeState;
}

export interface OwnerFacts {
  readonly account: AccountAddress;
  /** True only when Concordium's check of the badge and the key binding passed. */
  readonly verified: boolean;
}

export interface ProvedFact {
  readonly fact: Fact;
  readonly provedAt: Date;
  readonly anchor: TransactionHash;
  readonly pin: TransactionHash | null;
}

export interface WalletFacts {
  readonly account: AccountAddress;
  /** "agent" only when it is the account the agent's vault holds; null when it could not be told. */
  readonly whose: WalletOwner | null;
  readonly checkedAt: Date | null;
}

export interface AnchoredReceipt {
  readonly hash: TransactionHash;
  readonly at: Date | null;
  readonly transaction: TransactionHash;
  /**
   * What the transaction itself holds: the record's newest hash when the anchor was made, and that record's line count.
   * The receipt is covered by this head through the hash chain. Null when the API did not say.
   */
  readonly head: { readonly hash: TransactionHash; readonly count: number } | null;
  readonly verdict: ReceiptVerdict;
}

export interface PriceFacts {
  /** Millionths of the unit. A bigint: money is never a float. */
  readonly amounts: readonly { readonly unit: Unit; readonly amount: bigint }[];
  readonly payTo: AccountAddress;
  readonly checkedAt: Date | null;
}

/**
 * Per unit the owner budgeted in, the most one payment may be without the owner's passkey (agent_public._spending).
 * 0n when every payment waits for it.
 */
export interface SpendingLimit {
  readonly unit: Unit;
  /** Millionths of the unit. A bigint: money is never a float. */
  readonly perPayment: bigint;
}

export interface PublicFacts {
  readonly network: Network;
  readonly registered: boolean;
  readonly badge: BadgeFacts | null;
  readonly owner: OwnerFacts | null;
  readonly facts: readonly ProvedFact[];
  readonly wallet: WalletFacts | null;
  readonly lastAnchor: AnchoredReceipt | null;
  readonly price: PriceFacts | null;
  /** Empty when the owner has no live budget, or when the limits did not check out ("spending" is then unread). */
  readonly spending: readonly SpendingLimit[];
  readonly unread: ReadonlySet<Part>;
  /** When the chain checks (badge, owner, receipt) were read. */
  readonly checkedAt: Date | null;
}

export type FactsReading = { readonly ok: true; readonly facts: PublicFacts } | { readonly ok: false; readonly reason: string };

export interface ReadFactsOptions {
  readonly api: ApiBinding;
  readonly apiKey: string | undefined;
  readonly userId: string;
  readonly timeoutMs?: number;
}

/** Never throws: every failure comes back as `{ ok: false }`, and the page then says the checks could not be read. */
export async function readPublicFacts(options: ReadFactsOptions): Promise<FactsReading> {
  const reading = await fetchFacts(options);
  if (!reading.ok) logWarning("public_facts_failed", { user: shortId(options.userId), reason: reading.reason });
  return reading;
}

async function fetchFacts(options: ReadFactsOptions): Promise<FactsReading> {
  if (options.apiKey === undefined || options.apiKey.length === 0) return { ok: false, reason: "no_api_key" };
  const url = new URL("/internal/agents/public", API_ORIGIN);
  url.searchParams.set("user_id", options.userId);

  let response: Response;
  try {
    response = await options.api.fetch(url.toString(), {
      method: "GET",
      headers: { Authorization: `Bearer ${options.apiKey}`, Accept: "application/json" },
      // A redirect would carry the key to wherever it points; the contract has none, so any 3xx is a failure.
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return { ok: false, reason: timedOut ? "timeout" : "network" };
  }
  if (response.status !== 200) {
    await response.body?.cancel();
    return { ok: false, reason: `status_${response.status}` };
  }
  return parseAnswer(response, options.userId);
}

async function parseAnswer(response: Response, userId: string): Promise<FactsReading> {
  const declared = Number(response.headers.get("Content-Length") ?? "0");
  if (declared > MAX_ANSWER_BYTES) {
    await response.body?.cancel();
    return { ok: false, reason: "too_large" };
  }
  let body: unknown;
  try {
    const text = await response.text();
    if (text.length > MAX_ANSWER_BYTES) return { ok: false, reason: "too_large" };
    body = JSON.parse(text);
  } catch {
    // Not logged: a parse error's message quotes the answer, and nothing the API answers is logged here.
    return { ok: false, reason: "bad_body" };
  }
  const facts = parsePublicFacts(body, userId);
  return facts === null ? { ok: false, reason: "bad_body" } : { ok: true, facts };
}

function objectOf(value: unknown): object | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
}

function timeOf(value: unknown): Date | null {
  if (typeof value !== "string" || !TIME_PATTERN.test(value)) return null;
  const moment = new Date(value);
  return Number.isNaN(moment.getTime()) ? null : moment;
}

/**
 * The API's answer, checked. Null when it is not an answer about this user on a known network: a mixed-up reply must
 * never show one owner's facts on another's page. Within it, each part that does not check out is dropped alone.
 */
export function parsePublicFacts(body: unknown, userId: string): PublicFacts | null {
  const root = objectOf(body);
  if (root === null || field(root, "user_id") !== userId) return null;
  const network = oneOf(NETWORKS, field(root, "network"));
  if (network === null) return null;
  const listed = field(root, "unread");
  const unread = new Set(Array.isArray(listed) ? listed.flatMap((part) => oneOf(PARTS, part) ?? []) : []);
  const spending = parseSpending(field(root, "spending"));
  if (spending === null) unread.add("spending");
  return {
    network,
    registered: field(root, "registered") === true,
    badge: parseBadge(field(root, "badge")),
    owner: parseOwner(field(root, "owner")),
    facts: parseFacts(field(root, "facts")),
    wallet: parseWallet(field(root, "wallet")),
    lastAnchor: parseAnchor(field(root, "last_anchor")),
    price: parsePrice(field(root, "price")),
    spending: spending ?? [],
    unread,
    checkedAt: timeOf(field(root, "checked_at")),
  };
}

function parseBadge(value: unknown): BadgeFacts | null {
  const badge = objectOf(value);
  if (badge === null) return null;
  const address = field(badge, "address");
  const state = oneOf(BADGE_STATES, field(badge, "status"));
  if (!isBadge(address) || state === null) return null;
  const agentId = field(badge, "agent_id");
  return { address, agentId: typeof agentId === "string" && AGENT_ID_PATTERN.test(agentId) ? agentId : null, state };
}

function parseOwner(value: unknown): OwnerFacts | null {
  const owner = objectOf(value);
  if (owner === null) return null;
  const account = field(owner, "account");
  return isAccountAddress(account) ? { account, verified: field(owner, "verified") === true } : null;
}

function transactionIn(value: unknown): TransactionHash | null {
  const link = objectOf(value);
  const transaction = link === null ? null : field(link, "transaction");
  return isTransactionHash(transaction) ? transaction : null;
}

function accountIn(value: unknown): AccountAddress | null {
  const link = objectOf(value);
  const account = link === null ? null : field(link, "account");
  return isAccountAddress(account) ? account : null;
}

function parseFacts(value: unknown): ProvedFact[] {
  if (!Array.isArray(value)) return [];
  const proved = new Map<Fact, ProvedFact>();
  for (const entry of value) {
    const item = objectOf(entry);
    if (item === null) continue;
    const fact = oneOf(FACTS, field(item, "fact"));
    const provedAt = timeOf(field(item, "proved_at"));
    const anchor = transactionIn(field(item, "anchor"));
    // One line per fact: a second entry for the same fact is not shown twice.
    if (fact === null || provedAt === null || anchor === null || proved.has(fact)) continue;
    proved.set(fact, { fact, provedAt, anchor, pin: transactionIn(field(item, "pin")) });
  }
  return FACTS.flatMap((fact) => proved.get(fact) ?? []);
}

function parseWallet(value: unknown): WalletFacts | null {
  const wallet = objectOf(value);
  if (wallet === null) return null;
  const account = field(wallet, "account");
  if (!isAccountAddress(account)) return null;
  return { account, whose: oneOf(WALLET_OWNERS, field(wallet, "whose")), checkedAt: timeOf(field(wallet, "checked_at")) };
}

function parseAnchor(value: unknown): AnchoredReceipt | null {
  const anchor = objectOf(value);
  if (anchor === null) return null;
  const hash = field(anchor, "hash");
  const transaction = field(anchor, "transaction");
  const verdict = oneOf(RECEIPT_VERDICTS, field(anchor, "verdict"));
  // A receipt is shown only with what its check found: without a verdict the page would have to guess one.
  if (!isTransactionHash(hash) || !isTransactionHash(transaction) || verdict === null) return null;
  const head = field(anchor, "head");
  const count = field(anchor, "count");
  const held = isTransactionHash(head) && typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? { hash: head, count } : null;
  return { hash, at: timeOf(field(anchor, "at")), transaction, head: held, verdict };
}

function parseAmount(value: unknown): { readonly unit: Unit; readonly amount: bigint } | null {
  const entry = objectOf(value);
  if (entry === null) return null;
  const unit = oneOf(UNITS, field(entry, "unit"));
  const digits = field(entry, "amount");
  if (unit === null || typeof digits !== "string" || !AMOUNT_PATTERN.test(digits)) return null;
  const amount = BigInt(digits);
  return amount <= MAX_AMOUNT ? { unit, amount } : null;
}

function parsePrice(value: unknown): PriceFacts | null {
  const price = objectOf(value);
  if (price === null) return null;
  const payTo = accountIn(field(price, "pay_to"));
  const listed = field(price, "amounts");
  const amounts = Array.isArray(listed) ? listed.flatMap((entry) => parseAmount(entry) ?? []) : [];
  // A price is shown only when it is whole: what is asked and whom it pays.
  if (payTo === null || amounts.length === 0) return null;
  return { amounts, payTo, checkedAt: timeOf(field(price, "checked_at")) };
}

function parseLimit(value: unknown): SpendingLimit | null {
  const entry = objectOf(value);
  if (entry === null) return null;
  const unit = oneOf(UNITS, field(entry, "unit"));
  const digits = field(entry, "per_payment");
  if (unit === null || typeof digits !== "string" || !LIMIT_PATTERN.test(digits)) return null;
  const perPayment = BigInt(digits);
  return perPayment <= MAX_AMOUNT ? { unit, perPayment } : null;
}

/**
 * The spending limits, or null when they do not check out. Unlike the other parts, one entry that does not check out
 * fails them all rather than being dropped alone: a limit left out, or a second one for the same unit, could show
 * less than the agent may really pay, and a limit shown too low is a promise the agent does not keep. An answer
 * without the field (an API from before it) has no limit to show.
 */
function parseSpending(value: unknown): SpendingLimit[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const limits: SpendingLimit[] = [];
  for (const entry of value) {
    const limit = parseLimit(entry);
    if (limit === null || limits.some((seen) => seen.unit === limit.unit)) return null;
    limits.push(limit);
  }
  return limits;
}
