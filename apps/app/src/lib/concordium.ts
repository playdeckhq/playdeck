/**
 * Concordium in the browser: where the persona stands on chain, and signing its registration
 * with the owner's own wallet.
 *
 * The backend builds each step (services/api/api/concordium.py) and never holds the owner's
 * key. Here the owner's Concordium wallet signs what the backend built. The wallet helper and
 * the Concordium SDK are loaded only when a step is signed, so they add nothing to other pages.
 */
import type { SmartContractParameters, WalletApi } from "@concordium/browser-wallet-api-helpers";

import { apiGet, apiPost, apiPut } from "./api";

export type StepId = "bind_key" | "register" | "pin_card";

export interface ConcordiumState {
  user_id: string;
  network: string;
  status: "none" | "key_bound" | "registered" | "pinned" | "revoked";
  key: { namespace: string; address: string } | null;
  owner_account: string | null;
  /** The agent's number in Concordium's Agent Registry. */
  token_id: string | null;
  /** The agent's token address: what a "Verified by Concordium" badge carries. */
  badge: string | null;
  card_url: string | null;
  card_hash: string | null;
  steps: { id: StepId; done: boolean }[];
  /** What another agent pays for one call to this persona, in micro CCD, as digits. Null: calls are free. */
  price_micro_ccd: string | null;
  updated_at: string | null;
}

export interface ConcordiumConfig {
  network: string;
  key_namespace: string;
  steps: StepId[];
  /** True on a developer's machine that has a test key set up to sign in place of a wallet. */
  dev_signer: boolean;
  dev_owner_account: string | null;
}

/** One contract call as the backend hands it over: built by Concordium's registry service, not yet signed. */
export interface BuiltCall {
  contract_address: { index: number; subindex: number };
  receive_name: string;
  parameter_json: unknown;
  parameter_hex: string;
  suggested_energy: number;
}

export interface NextStep {
  step: StepId | null;
  transaction: BuiltCall | null;
  state: ConcordiumState;
}

/** Concordium's own check of a badge. Only the parts the app shows are typed. */
export interface BadgeCheck {
  badge_valid: boolean;
  issues: string[];
  checks: Record<string, boolean | string>;
}

/** An agent as Concordium's Agent Registry records it. */
export interface DirectoryAgent {
  /** The agent's number in the registry. */
  number: string;
  /** The token address. A listing does not carry it; a look-up does. */
  badge: string | null;
  owner_account: string;
  card_url: string | null;
  card_hash: string | null;
  status: string;
  registered_at: string | null;
  /** What the agent's pinned card calls it, when the card index has read that card. Listings only. */
  name?: string | null;
  /** What the pinned card says the agent does. Listings only. */
  description?: string | null;
}

/** What an agent says about itself, and whether those are the words its owner pinned on chain. */
export interface DirectoryCard {
  name: string;
  description: string;
  /** Where the agent takes requests from other agents. Null when its card names no address. */
  a2a_url: string | null;
  skills: string[];
  verified: boolean;
}

export interface DirectoryEntry {
  agent: DirectoryAgent;
  card: DirectoryCard | null;
  /** Why the card could not be read, when it could not. */
  card_problem: string | null;
}

export interface DirectoryListing {
  total: number;
  agents: DirectoryAgent[];
  /** Where the answer to a search came from: what pinned cards say, or the registry's own search. Null for the newest. */
  searched?: "cards" | "registry" | null;
}

export const getConcordiumConfig = () => apiGet<ConcordiumConfig>("/api/concordium/config");

export const listDirectory = (query = "", limit = 8) =>
  apiGet<DirectoryListing>(`/api/concordium/directory?q=${encodeURIComponent(query)}&limit=${limit}`);

export const lookUpAgent = (reference: string) =>
  apiGet<DirectoryEntry>(`/api/concordium/directory/${encodeURIComponent(reference)}`, { noCache: true });

export const getConcordiumState = (userId: string) =>
  apiGet<ConcordiumState>(`/api/concordium/${userId}`, { noCache: true });

export const nextConcordiumStep = (userId: string, ownerAccount: string) =>
  apiPost<NextStep>(`/api/concordium/${userId}/next`, { owner_account: ownerAccount });

export const refreshConcordiumState = (userId: string) =>
  apiPost<ConcordiumState>(`/api/concordium/${userId}/refresh`, {});

// ── The price of a call ──────────────────────────────────────────────

/** One CCD in micro CCD. Amounts are whole micro CCD, held as bigint, so no price is ever rounded. Written with BigInt(), because this app's build target has no bigint literals. */
const MICRO_CCD_PER_CCD = BigInt(1_000_000);
/** The largest price the backend takes: 1,000 CCD. */
export const MAX_PRICE_MICRO_CCD = BigInt(1_000) * MICRO_CCD_PER_CCD;

// Matches an amount of CCD as a person types it: up to four digits, then at most six decimal places.
// One CCD is a million micro CCD, so a seventh place would be less than the smallest amount there is.
const CCD_AMOUNT = /^(\d{1,4})(?:\.(\d{1,6}))?$/;

/** What was typed, in micro CCD. Null when it is not an amount between one micro CCD and the largest price. */
export function microCcdOf(typed: string): bigint | null {
  const match = CCD_AMOUNT.exec(typed.trim());
  if (!match) return null;
  const [, whole = "0", fraction = ""] = match;
  const amount = BigInt(whole) * MICRO_CCD_PER_CCD + BigInt(fraction.padEnd(6, "0"));
  return amount >= BigInt(1) && amount <= MAX_PRICE_MICRO_CCD ? amount : null;
}

/** Micro CCD as CCD, with no trailing zeros: 20000n is "0.02". */
export function ccdOf(microCcd: bigint): string {
  const whole = microCcd / MICRO_CCD_PER_CCD;
  // The pattern matches the zeros at the end of the six decimal places, which say nothing.
  const fraction = (microCcd % MICRO_CCD_PER_CCD).toString().padStart(6, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

export interface CallPrice {
  micro_ccd: string | null;
  /** The Concordium account that is paid: the persona's owner. */
  pay_to: string | null;
}

/** Sets what other agents pay for a call to this persona. Null makes calls free again. */
export const setCallPrice = (userId: string, microCcd: bigint | null) =>
  apiPut<CallPrice>(`/api/concordium/${userId}/price`, { micro_ccd: microCcd === null ? null : microCcd.toString() });

/** The call that switches the persona off for good, built for the owner's account to sign. Nothing is sent. */
export const buildSwitchOff = (userId: string, ownerAccount: string) =>
  apiPost<{ transaction: BuiltCall; state: ConcordiumState }>(`/api/concordium/${userId}/switch-off`, { owner_account: ownerAccount });

/** Local development only: switches the persona off with the server's test key. */
export const switchOffWithTestKey = (userId: string) =>
  apiPost<ConcordiumState>(`/api/concordium/${userId}/dev-switch-off`, {});

export const registerWithTestKey = (userId: string) =>
  apiPost<ConcordiumState>(`/api/concordium/${userId}/dev-register`, {});

export const checkBadge = (userId: string) =>
  apiGet<BadgeCheck>(`/api/concordium/${userId}/badge-check`, { noCache: true });

/** What to show for a failed call: the API helper's message, or the plain text written by the wallet code below. */
export function messageOf(error: unknown): string {
  if (!(error instanceof Error)) return "Something went wrong. Try again.";
  return error.message || "Something went wrong. Try again.";
}

// ── The owner's wallet ───────────────────────────────────────────────

// Hash of testnet's genesis block. The wallet names the chain it is set to by this hash.
const TESTNET_GENESIS = "4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796";
const NODE_URL = "https://grpc.testnet.concordium.com";
const NODE_PORT = 20000;
/** How long to look for the wallet extension before saying it is not installed. */
const WALLET_DETECT_MS = 2500;
/** A transaction is final in a few seconds. Past this something is wrong, and the owner is told to check. */
const FINAL_TIMEOUT_MS = 120_000;

/** A problem with the wallet that the owner can fix: not installed, wrong network, a step the chain refused. */
export class WalletError extends Error {}

/** The owner closed the wallet's request without approving it. A choice, not a failure. */
export class WalletRejected extends WalletError {}

export interface Wallet {
  account: string;
  /** Ask the wallet to sign and send one step. Resolves with the transaction hash once the owner approves. */
  sign(call: BuiltCall): Promise<string>;
  /** Wait until the chain has made that transaction final. Rejects if the chain refused it. */
  waitUntilFinal(hash: string): Promise<void>;
}

/** True when a wallet error says the owner declined, in the words the Concordium wallet uses for that. */
export function isRejection(cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : String(cause);
  return message.toLowerCase().includes("reject");
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function requestAccount(provider: WalletApi): Promise<string> {
  let accounts: string[];
  try {
    accounts = await provider.requestAccounts();
  } catch (cause) {
    throw new WalletError("The wallet did not connect. Approve the connection in the wallet, then try again.", { cause });
  }
  const account = accounts[0];
  if (account === undefined) throw new WalletError("The wallet shared no account. Pick one in the wallet, then try again.");
  return account;
}

/**
 * Find the Concordium wallet in this browser and connect an account on testnet.
 * `onFound` runs once the wallet is there and before it asks the owner to approve the connection, so the page
 * can say that the next move is theirs.
 */
export async function openWallet(onFound?: () => void): Promise<{ provider: WalletApi; account: string }> {
  const { detectConcordiumProvider } = await import("@concordium/browser-wallet-api-helpers");

  let provider: WalletApi;
  try {
    provider = await detectConcordiumProvider(WALLET_DETECT_MS);
  } catch (cause) {
    throw new WalletError(
      "No Concordium wallet was found in this browser. Install the Concordium Wallet extension, then try again.",
      { cause },
    );
  }
  onFound?.();
  const account = await requestAccount(provider);
  if ((await provider.getSelectedChain()) !== TESTNET_GENESIS) {
    throw new WalletError("Switch the wallet to Concordium Testnet, then try again.");
  }
  return { provider, account };
}

/**
 * Find the Concordium wallet in this browser, connect an account on testnet and return a signer for it.
 * `onFound` is passed on to openWallet.
 */
export async function connectWallet(onFound?: () => void): Promise<Wallet> {
  // The SDK is loaded while the wallet is being found, since finding it is the part that waits on the owner.
  const [{ provider, account }, sdk] = await Promise.all([openWallet(onFound), import("@concordium/web-sdk")]);

  const client = new sdk.ConcordiumGRPCWebClient(NODE_URL, NODE_PORT);
  // The wallet shows the owner what they are signing, and for that it needs the contract's own
  // schema. Each registry embeds its schema on chain, so it is read from there, once per contract.
  const schemas = new Map<number, { value: string; version: 0 | 1 | undefined }>();

  async function schemaOf(call: BuiltCall) {
    const { index, subindex } = call.contract_address;
    const known = schemas.get(index);
    if (known !== undefined) return known;
    const instance = await client.getInstanceInfo(sdk.ContractAddress.create(index, subindex));
    const raw = await client.getEmbeddedSchema(instance.sourceModule);
    if (raw === undefined) {
      throw new WalletError("The registry contract carries no schema, so the wallet cannot show what you would sign.");
    }
    const schema = { value: toBase64(new Uint8Array(raw.buffer)), version: raw.type === "unversioned" ? raw.version : undefined };
    schemas.set(index, schema);
    return schema;
  }

  async function sign(call: BuiltCall): Promise<string> {
    const schema = await schemaOf(call);
    try {
      return await provider.sendTransaction(
        account,
        sdk.AccountTransactionType.Update,
        {
          amount: sdk.CcdAmount.zero(),
          address: sdk.ContractAddress.create(call.contract_address.index, call.contract_address.subindex),
          receiveName: sdk.ReceiveName.fromString(call.receive_name),
          maxContractExecutionEnergy: sdk.Energy.create(call.suggested_energy),
        },
        // The registry service writes the parameters in the JSON form of the contract's schema,
        // so the wallet serialises them to the same bytes the service computed.
        call.parameter_json as SmartContractParameters,
        { type: "module", value: schema.value },
        schema.version,
      );
    } catch (cause) {
      if (isRejection(cause)) throw new WalletRejected("You did not approve the step, so nothing was sent.", { cause });
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new WalletError(`The wallet could not sign the step, so nothing was sent. It said: ${detail}`, { cause });
    }
  }

  async function waitUntilFinal(hash: string): Promise<void> {
    const { summary } = await client.waitForTransactionFinalization(sdk.TransactionHash.fromHexString(hash), FINAL_TIMEOUT_MS);
    // The SDK gives null for a kind of outcome it does not know, which a contract call never is.
    if (summary === null) {
      throw new WalletError("The chain answered in a form this app does not read. Check the transaction before trying again.");
    }
    // Undefined means the call went through. A reason, or null for one the SDK cannot name, means it did not.
    const refusal = sdk.getTransactionRejectReason(summary);
    if (refusal !== undefined) {
      throw new WalletError(`The chain refused the step (${refusal?.tag ?? "no reason given"}). Nothing changed.`);
    }
  }

  return { account, sign, waitUntilFinal };
}
