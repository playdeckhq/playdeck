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

/**
 * What was typed, in micro CCD (or millionths of EUDemo, which has the same six decimals). Null when it is not an
 * amount between one millionth and the largest price.
 */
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

/**
 * What a call costs. A call may be paid in CCD, in EUDemo (a test euro token on testnet, also six decimals), or in
 * either; each amount is digits of millionths of its unit. Null: that unit is not taken. Both null: calls are free.
 */
export interface CallPrice {
  micro_ccd: string | null;
  eudemo: string | null;
  /** The Concordium account that is paid: the persona's agentWallet on chain. */
  pay_to: string | null;
}

export const getCallPrice = (userId: string) => apiGet<CallPrice>(`/api/concordium/${userId}/price`, { noCache: true });

/** Sets what other agents pay for a call to this persona, in each unit. Null stops taking that unit. */
export const setCallPrice = (userId: string, price: { microCcd: bigint | null; eudemo: bigint | null }) =>
  apiPut<CallPrice>(`/api/concordium/${userId}/price`, {
    micro_ccd: price.microCcd === null ? null : price.microCcd.toString(),
    eudemo: price.eudemo === null ? null : price.eudemo.toString(),
  });

/** The call that switches the persona off for good, built for the owner's account to sign. Nothing is sent. */
export const buildSwitchOff = (userId: string, ownerAccount: string) =>
  apiPost<{ transaction: BuiltCall; state: ConcordiumState }>(`/api/concordium/${userId}/switch-off`, { owner_account: ownerAccount });

/**
 * Where buyers pay this persona, as the Agent Registry names it. "ready" carries the owner's setAgentWallet call,
 * already signed by the persona's own account; "unavailable" says why payments stay with the owner's account.
 */
export interface AgentWalletMove {
  status: "ready" | "done" | "unavailable";
  reason: string | null;
  wallet: string | null;
  transaction: BuiltCall | null;
}

export const buildAgentWalletMove = (userId: string, ownerAccount: string) =>
  apiPost<AgentWalletMove>(`/api/concordium/${userId}/agent-wallet`, { owner_account: ownerAccount });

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

/**
 * Whether a failed call means the owner has no agent yet. The API answers "Create your agent first." until
 * onboarding has made one; an API deployed before 8 Dec 2026 still says "Create your persona first.", so both match.
 */
export function isNoAgentYet(message: string): boolean {
  return message.includes("agent first") || message.includes("persona first");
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

/** The chain refused a sent call. `code` is the contract's own error code when the contract itself refused it. */
export class ChainRefused extends WalletError {
  constructor(
    message: string,
    readonly code: number | null,
  ) {
    super(message);
  }
}

/** One step the owner sent: the transaction, and the account that paid its fee when it was not the owner. */
export interface SentStep {
  hash: string;
  /** Playdeck's fee payer, when it co-signed. Null when the owner paid the fee. */
  sponsor: string | null;
  /** Why Playdeck did not pay the fee this time. Null when it did. */
  unsponsoredReason: string | null;
}

/** The step names the API records a sent transaction under. */
export type SentStepName = StepId | "switch_off" | "set_wallet";

/** Playdeck's fee payer's answer for one call: the co-signed transaction, or why the owner pays the fee this time. */
export type SponsorAnswer = { sponsored: true; sponsor: string; transaction: string; expiry: string } | { sponsored: false; reason: string };

/** Ask Playdeck's fee payer to co-sign one call. Never throws: when it cannot, the owner pays the fee. */
async function askSponsor(userId: string, account: string, call: BuiltCall): Promise<SponsorAnswer> {
  try {
    return await apiPost<SponsorAnswer>(`/api/concordium/${userId}/sponsor`, { owner_account: account, transaction: call });
  } catch (cause) {
    return { sponsored: false, reason: messageOf(cause) };
  }
}

/** Record who signed a sent step and who paid its fee, so the Receipts page can show it with the explorer link. */
export const recordSentStep = (userId: string, step: SentStepName, sent: SentStep, account: string) =>
  apiPost<{ recorded: boolean; receipt_hash: string | null }>(`/api/concordium/${userId}/sent`, {
    step,
    transaction_hash: sent.hash,
    owner_account: account,
    sponsor: sent.sponsor,
  });

export interface Wallet {
  account: string;
  /**
   * Ask the wallet to sign and send one step. Playdeck's fee payer co-signs first when it will, so the wallet shows
   * a free transaction; otherwise the owner signs the same call alone and pays the fee. Resolves once the owner
   * approves.
   */
  sign(call: BuiltCall, userId: string): Promise<SentStep>;
  /**
   * The same for a call that carries the owner's own CCD into the contract (a payable entrypoint such as the market
   * escrow's `open`), with the fee payer asked through `askSponsor`. The sponsor pays the fee only: the co-signed
   * call is checked to move exactly `amountMicroCcd` before the wallet is shown it.
   */
  sendCall(call: BuiltCall, amountMicroCcd: bigint, askSponsor: () => Promise<SponsorAnswer>): Promise<SentStep>;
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

  /**
   * The co-signed call, if it is exactly the call that was asked for. The wallet shows the owner what they sign, and
   * this checks the same before it is shown: sender, contract, entrypoint, parameter and the CCD it moves.
   */
  function sponsoredCall(text: string, call: BuiltCall, amountMicroCcd: bigint) {
    const signable = sdk.Transaction.fromJSONString(text, sdk.Transaction.signableFromJSON);
    const payload = signable.payload;
    if (payload.type !== sdk.AccountTransactionType.Update) return null;
    const same =
      signable.header.sender.address === account &&
      payload.address.index === BigInt(call.contract_address.index) &&
      payload.address.subindex === BigInt(call.contract_address.subindex) &&
      payload.receiveName.value === call.receive_name &&
      sdk.Parameter.toHexString(payload.message) === call.parameter_hex &&
      payload.amount.microCcdAmount === amountMicroCcd;
    return same ? { ...signable, payload } : null;
  }

  async function sendCall(call: BuiltCall, amountMicroCcd: bigint, askFeePayer: () => Promise<SponsorAnswer>): Promise<SentStep> {
    const schema = await schemaOf(call);
    const offer = await askFeePayer();
    const sponsored = offer.sponsored ? sponsoredCall(offer.transaction, call, amountMicroCcd) : null;
    let walletSaid: string | null = null;
    if (offer.sponsored && sponsored !== null) {
      try {
        const hash = await provider.sendSponsoredTransaction(account, sponsored, {
          type: "ModuleSchema",
          // The wallet API types the schema as a Node Buffer; Next.js provides Buffer in the browser bundle.
          value: Buffer.from(schema.value, "base64"),
          ...(schema.version === undefined ? {} : { version: schema.version }),
        });
        return { hash, sponsor: offer.sponsor, unsponsoredReason: null };
      } catch (cause) {
        if (isRejection(cause)) throw new WalletRejected("You did not approve the step, so nothing was sent.", { cause });
        // A wallet without sponsored transactions, or a sponsor's signature it does not take: the owner sends it alone.
        walletSaid = cause instanceof Error ? cause.message : String(cause);
      }
    }
    const reason = !offer.sponsored ? offer.reason : sponsored === null ? "Playdeck's co-signed call did not match the step." : `The wallet did not take the free transaction (${walletSaid}).`;
    try {
      const hash = await provider.sendTransaction(
        account,
        sdk.AccountTransactionType.Update,
        {
          amount: sdk.CcdAmount.fromMicroCcd(amountMicroCcd),
          address: sdk.ContractAddress.create(call.contract_address.index, call.contract_address.subindex),
          receiveName: sdk.ReceiveName.fromString(call.receive_name),
          maxContractExecutionEnergy: sdk.Energy.create(call.suggested_energy),
        },
        // The API writes the parameters in the JSON form of the contract's schema,
        // so the wallet serialises them to the same bytes the service computed.
        call.parameter_json as SmartContractParameters,
        { type: "module", value: schema.value },
        schema.version,
      );
      return { hash, sponsor: null, unsponsoredReason: reason };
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
      const code = refusal?.tag === sdk.RejectReasonTag.RejectedReceive ? refusal.rejectReason : null;
      throw new ChainRefused(`The chain refused the step (${refusal?.tag ?? "no reason given"}). Nothing changed.`, code);
    }
  }

  const sign = (call: BuiltCall, userId: string) => sendCall(call, BigInt(0), () => askSponsor(userId, account, call));

  return { account, sign, sendCall, waitUntilFinal };
}
