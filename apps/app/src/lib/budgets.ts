/**
 * Spending: the budgets an owner gives their persona, each spend it asks for, and the passkey tap that
 * approves one. The backend serves them at /api/budgets (services/api/api/budgets.py).
 *
 * A budget, and every spend from it, is in one unit: CCD, or EUDemo, a test euro token on Concordium testnet. Both
 * have six decimals. Amounts arrive as strings of whole millionths of the unit (the API keeps the `*_micro_ccd`
 * names for both) and are handled as bigint here, so no amount is ever rounded.
 */
import { apiGet, apiPost, invalidate } from "./api";
import { explorerAccount, explorerTransaction } from "./explorer";
import { assertionJSON, attestationJSON, creationOptions, requestOptions, type CreationOptionsJSON, type RequestOptionsJSON } from "./webauthn";

// The app targets ES2017, which has no bigint literals; BigInt() gives the same values.
const MICRO_PER_CCD = BigInt(1_000_000);
export const ZERO = BigInt(0);
export const HUNDRED = BigInt(100);
const MICRO_DIGITS = 6;

export type BudgetState = "active" | "paused" | "revoked" | "ended";

export type Unit = "CCD" | "EUDemo";
export const UNITS: readonly Unit[] = ["CCD", "EUDemo"];
/** How a unit is named where it is chosen or explained. A test token never reads as real money. */
export const UNIT_NAMES: Readonly<Record<Unit, string>> = { CCD: "CCD", EUDemo: "EUDemo (test euro token)" };

/** The unit a row names, matched without case as the payment network does. Rows from before EUDemo are CCD. */
export function unitOf(asset: string | null | undefined): Unit {
  return (asset ?? "").toUpperCase() === "EUDEMO" ? "EUDemo" : "CCD";
}

export interface Budget {
  id: string;
  name: string;
  task_id: string | null;
  /** CCD or EUDemo. Every amount of the budget is in this unit. */
  asset: string;
  cap_micro_ccd: string;
  spent_micro_ccd: string;
  remaining_micro_ccd: string;
  ask_above_micro_ccd: string;
  payees: string[];
  verified_only: boolean;
  ends_at: string;
  status: "active" | "paused" | "revoked";
  state: BudgetState;
  hash: string;
  created_at: string;
}

/** What Concordium's Agent Registry said about the payee when the price was read. The passkey signs it too. */
export interface SellerTerms {
  verdict: "verified" | "unverified" | "refused";
  badge: string | null;
  token_id: string | null;
  source: string;
}

export type SpendStatus = "pending" | "approved" | "paying" | "paid" | "declined" | "refused" | "expired" | "failed";

/** What the owner's passkey signs: these exact fields, hashed. */
export interface SpendTerms {
  id: string;
  persona: string;
  budget_id: string | null;
  task: string | null;
  url: string;
  host: string;
  payee: string;
  asset: Unit;
  amount_micro_ccd: string;
  network: string;
  expires_at: string;
  nonce: string;
  /** Absent on spends written before the payee was checked on Concordium. */
  seller?: SellerTerms;
  /** Present when the purchase is a POST: the exact JSON text sent, and its sha256. */
  method?: "POST";
  body?: string;
  body_sha256?: string;
}

export interface Spend {
  id: string;
  budget_id: string | null;
  url: string;
  host: string;
  payee: string;
  payer: string | null;
  asset: string;
  amount_micro_ccd: string;
  hash: string;
  status: SpendStatus;
  expires_at: string;
  approved_at: string | null;
  passkey_id: string | null;
  receipt_hash: string | null;
  tx_hash: string | null;
  memo: string | null;
  error: string | null;
  created_at: string;
  request: SpendTerms;
}

export interface Passkey {
  id: string;
  credential_id: string;
  rp_id: string;
  label: string;
  in_vault: boolean;
  created_at: string;
  last_used_at: string | null;
}

export interface PersonaWallet {
  available: boolean;
  problem: string | null;
  account: string | null;
  public_key?: string;
  key_source?: "derived" | "imported";
  no_tap_micro_ccd?: number;
}

export interface Spending {
  budgets: Budget[];
  spends: Spend[];
  passkeys: Passkey[];
  wallet: PersonaWallet;
  network: string;
}

export interface NewBudget {
  name: string;
  cap_micro_ccd: string;
  ends_at: string;
  payees: string[];
  verified_only: boolean;
  ask_above_micro_ccd: string;
  asset: Unit;
}

export interface Approved {
  spend: Spend;
  paid: { transaction: string; amount: string; pay_to: string } | null;
  error: string | null;
  receipt_hash: string | null;
}

// ── Amounts ───────────────────────────────────────────────────────────

// Matches an amount as a person types it, in CCD or EUDemo: whole units, and at most six decimals.
const CCD_TEXT = /^(\d{1,7})(?:\.(\d{0,6}))?$/;

/** "0.02" -> 20000n, in millionths of the unit. Null for anything that is not an amount. */
export function microOf(text: string): bigint | null {
  const match = CCD_TEXT.exec(text.trim());
  if (!match) return null;
  const whole = match[1] ?? "0";
  const fraction = (match[2] ?? "").padEnd(MICRO_DIGITS, "0");
  return BigInt(whole) * MICRO_PER_CCD + BigInt(fraction);
}

/** 20000n or "20000" -> "0.02", with no trailing zeros. */
export function ccdOf(micro: bigint | string): string {
  const value = typeof micro === "bigint" ? micro : BigInt(micro);
  const whole = value / MICRO_PER_CCD;
  const fraction = (value % MICRO_PER_CCD).toString().padStart(MICRO_DIGITS, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

/** An amount with its unit, as every money figure on screen is written: "0.5 EUDemo". */
export function moneyOf(micro: bigint | string, asset: string | null | undefined): string {
  return `${ccdOf(micro)} ${unitOf(asset)}`;
}

/** How much of a budget is used, from 0 to 100, for a bar. Computed in bigint, then made a small number. */
export function percentUsed(budget: Pick<Budget, "cap_micro_ccd" | "spent_micro_ccd">): number {
  const cap = BigInt(budget.cap_micro_ccd);
  if (cap === ZERO) return 100;
  const used = (BigInt(budget.spent_micro_ccd) * HUNDRED) / cap;
  return Number(used > HUNDRED ? HUNDRED : used);
}

/** Never more than eight characters of a hash or an account on screen. */
export function shortHash(value: string): string {
  return value.length <= 10 ? value : `${value.slice(0, 4)}…${value.slice(-4)}`;
}

// Where anyone can look a transaction or an account up (lib/explorer.ts). The wallet and identity pages use these names.
export const transactionLink = explorerTransaction;
export const accountLink = explorerAccount;

// ── Calls ─────────────────────────────────────────────────────────────

const base = (userId: string) => `/api/budgets/${userId}`;

export const getSpending = (userId: string) => apiGet<Spending>(base(userId), { noCache: true });

/** Only the agent's own account, as its vault holds it, for a page that needs nothing else from spending. */
export const getPersonaWallet = (userId: string, signal?: AbortSignal) =>
  apiGet<PersonaWallet>(`${base(userId)}/wallet`, { noCache: true, signal });

async function changed<T>(userId: string, call: Promise<T>): Promise<T> {
  const result = await call;
  invalidate(base(userId));
  return result;
}

export const createBudget = (userId: string, budget: NewBudget) => changed(userId, apiPost<Budget>(base(userId), budget));

export const setBudgetStatus = (userId: string, budgetId: string, status: "active" | "paused" | "revoked") =>
  changed(userId, apiPost<Budget>(`${base(userId)}/budget/${budgetId}/status`, { status }));

export const bindWallet = (userId: string, account: string) =>
  changed(userId, apiPost<PersonaWallet>(`${base(userId)}/wallet/bind`, { account }));

export const importWallet = (userId: string, exportText: string) =>
  changed(userId, apiPost<PersonaWallet>(`${base(userId)}/wallet/import`, { export: exportText }));

export const declineSpend = (userId: string, spendId: string) =>
  changed(userId, apiPost<Spend>(`${base(userId)}/spends/${spendId}/decline`, {}));

// ── Passkeys (WebAuthn) ───────────────────────────────────────────────

/** Adds a passkey on this device. The device asks for a fingerprint, face or PIN. */
export async function addPasskey(userId: string, label: string, name: string): Promise<Passkey> {
  const options = await apiPost<CreationOptionsJSON>(`${base(userId)}/passkeys/options`, { name });
  const credential = attestationJSON(await navigator.credentials.create({ publicKey: creationOptions(options) }));
  return changed(userId, apiPost<Passkey>(`${base(userId)}/passkeys`, { credential, label }));
}

/**
 * The owner's tap on one spend. The passkey signs the spend's own hash, the API checks it and pays at once,
 * and the vault checks the same signature again before it signs the transfer.
 */
export async function approveSpend(userId: string, spendId: string): Promise<Approved> {
  const { options } = await apiPost<{ options: RequestOptionsJSON; spend: Spend }>(`${base(userId)}/spends/${spendId}/options`, {});
  const credential = assertionJSON(await navigator.credentials.get({ publicKey: requestOptions(options) }));
  return changed(userId, apiPost<Approved>(`${base(userId)}/spends/${spendId}/approve`, { credential }));
}

/** What the device's own unlock is called, for the approve button. A guess from the platform; never a promise. */
export function unlockName(): string {
  if (typeof navigator === "undefined") return "passkey";
  const platform = navigator.userAgent;
  if (/iPhone|iPad/.test(platform)) return "Face ID";
  if (/Macintosh/.test(platform)) return "Touch ID";
  if (/Windows/.test(platform)) return "Windows Hello";
  if (/Android/.test(platform)) return "fingerprint";
  return "passkey";
}
