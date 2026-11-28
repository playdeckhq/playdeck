/**
 * Receipts: what was decided about the persona, each one chained to the one before it and
 * anchored on Concordium. The backend serves them at /api/receipts (services/api/api/receipts.py).
 *
 * This file also holds the words a receipt is shown with, so the page and anything else that
 * lists receipts say the same thing about the same decision.
 */
import { agentIdCaller, type AgentIdPerson } from "./agent-id";
import { apiGet } from "./api";

interface ReceiptBase {
  /** This receipt's hash. It is also its name. */
  hash: string;
  /** The hash of the receipt before it in the same chain. */
  previous: string;
  at: string;
  /** The Concordium transaction that anchors the record up to this receipt, once there is one. */
  anchor: string | null;
}

/** An agent's request to this persona, and what the gate in front of it decided. */
export interface CallReceipt extends ReceiptBase {
  kind: "call";
  allowed: boolean;
  /** Why the gate turned the caller away. Null when it let the caller through. */
  reason: string | null;
  /** Known only for a caller that named a badge. The owner's account is set once the checks passed. */
  agent: { badge: string; owner_account: string | null } | null;
  /**
   * The door the caller came to, as the gate recorded it: "verified" with a badge on Concordium, "peer" with a
   * token the owner issued, "public" with no proof, "agent-id" with an Agent ID holder behind its key. Null:
   * the gate named no door. Absent on an API from before the app was told, and then the app does not guess.
   */
  lane?: string | null;
  /** The id of the peer whose token held, on the peer lane. */
  peer?: string | null;
  /**
   * Set only for a caller on the Agent ID lane: who stood behind its key, as the gate read it from BNB Chain.
   * Such a caller has no badge and no verified owner on Concordium. Absent on an API from before the lane.
   */
  person?: AgentIdPerson | null;
}

/**
 * Something the owner or the persona decided: an answer to an approval ("decision"), an app given or taken
 * away ("permission"), or something the persona did without stopping to ask ("action"): because the owner
 * asked for it in chat, or because a rule allows it.
 */
export interface OwnReceipt extends ReceiptBase {
  kind: "decision" | "permission" | "action";
  decided_by: "you" | "rule";
  outcome: "done" | "declined" | "refused" | "failed";
  /** What it was about, as one line. */
  what: string;
  /**
   * The rule that decided it. For a permission, whether it was "granted" or "removed". For something the
   * owner decided without an approval, how they did, in words that follow "You".
   */
  detail: string | null;
  /** The app it touched, by the name its logo is filed under in /public/apps. */
  app: string | null;
  /** For a payment: the transfer on Concordium. Null for everything else. */
  payment: string | null;
  /** For a registry call the owner signed: that transaction on Concordium. Null for everything else. */
  transaction?: string | null;
}

export type Receipt = CallReceipt | OwnReceipt;

export interface Receipts {
  /** False when the API runs with no gate in front of it, so nothing was recorded. */
  available: boolean;
  receipts: Receipt[];
}

export const getReceipts = (userId: string) =>
  apiGet<Receipts>(`/api/receipts/${userId}`, { noCache: true });

/** One receipt, checked against Concordium. */
export interface ReceiptCheck {
  found: boolean;
  /** False while the anchor that will cover the receipt is still to come. */
  anchored: boolean;
  /** For one of the owner's own receipts: whether their chain holds up to it. Null for a call to the persona. */
  own_chain: boolean | null;
  /** Whether the record still leads, line by line, to the hash that was anchored. */
  in_record: boolean | null;
  /** Whether the anchoring transaction on Concordium carries that hash. */
  on_chain: boolean | null;
  transaction: string | null;
  /** Everything that can be checked was checked, and all of it agrees. */
  sound: boolean;
}

export const checkReceipt = (userId: string, hash: string) =>
  apiGet<ReceiptCheck>(`/api/receipts/${userId}/check/${hash}`, { noCache: true });

/** What a check found, as one line. */
export function verdictOf(check: ReceiptCheck): string {
  if (!check.found) return "This receipt is not in the record.";
  if (check.own_chain === false) return "Does not match: a receipt in your own chain was changed.";
  if (!check.anchored) return "Not anchored yet. The next anchor is written within the hour.";
  if (check.in_record === false) return "Does not match: the record no longer leads to the hash that was anchored.";
  if (check.on_chain === false) return "Does not match: the transaction on Concordium does not carry this record's hash.";
  return "Checked just now. The record leads to the hash on Concordium.";
}

/** Who made the decision: the owner, or a rule the persona follows. Refusals are listed on their own. */
export type ReceiptGroup = "you" | "rule" | "refused";

export interface ReceiptWords {
  /** What happened, as one line. */
  what: string;
  /** Who or what decided it. */
  why: string;
  group: ReceiptGroup;
}

/** The reason the gateway records for a caller that passed the gate and was asked to pay first. */
export const PAYMENT_REQUIRED = "payment_required";

// What the first receipt in a record names as the one before it: 32 zero bytes, in hex.
export const FIRST_RECEIPT = "0".repeat(64);

// Why the gate turned a caller away: what to call the refusal, and the reason in a few words.
// A reason the gate adds later falls back to its code, so it is never hidden.
const REFUSALS: Record<string, [what: string, why: string]> = {
  agent_proof_required: ["Refused an unsigned request", "No proof of who was calling"],
  bad_signature: ["Refused a request with a broken signature", "Signature did not match"],
  expired: ["Refused a stale request", "Signature had expired"],
  replay: ["Refused a repeated request", "Sent twice"],
  badge_header_missing: ["Refused a request that named no agent", "No badge"],
  badge_header_invalid: ["Refused a request with a malformed badge", "Not a badge"],
  unknown_badge: ["Refused an unverified agent", "No verified owner"],
  untrusted_registry: ["Refused an agent from another registry", "Registry not accepted"],
  revoked: ["Refused a switched-off agent", "Switched off by its owner"],
  key_mismatch: ["Refused a request signed with the wrong key", "Not this agent's key"],
  card_hash_mismatch: ["Refused an agent whose card was changed", "Card does not match the chain"],
  owner_fact_missing: ["Refused an agent whose owner has not proven enough", "Owner fact missing"],
  owner_denied: ["Refused an agent whose owner is not allowed", "Owner not allowed"],
  rate_limited: ["Refused an agent that called too often", "Too many requests"],
  registry_unavailable: ["Refused a call while Concordium was unreachable", "Could not check"],
  verification_unavailable: ["Refused a call that could not be checked", "Could not check"],
  bad_peer_token: ["Refused a caller with a token nobody holds", "Token not issued, or taken back"],
  agent_id_not_bound: ["Refused a signed request with no badge", "No Agent ID holder stands behind its key"],
};

/** The two ends of a long identifier. Enough to tell two apart; the whole of it goes in a tooltip. */
export function shortOf(text: string, ends = 4): string {
  return text.length <= ends * 2 + 1 ? text : `${text.slice(0, ends)}…${text.slice(-ends)}`;
}

// Matches a hex run of 32 characters or more: a fingerprint or hash written into a receipt's detail.
const LONG_HEX = /[0-9a-f]{32,}/gi;

/** A receipt detail as a person reads it: fingerprints cut to their two ends, so a line never runs wider than its row. */
function readable(detail: string): string {
  return detail.replace(LONG_HEX, (hex) => shortOf(hex));
}

// Matches a run of 20 or more characters from the hex, base58 and base64 alphabets: a badge, an account, a key or a
// digest written into a receipt. No word a person writes runs that long.
const LONG_ID = /[A-Za-z0-9+/=]{20,}/;
const LONG_IDS = new RegExp(LONG_ID.source, "g");

// Matches the API's name for an A2A caller with a badge, "the agent with badge <badge>"
// (services/api/agent/a2a_open.py), and captures the badge.
const BADGE_CALLER = /\bthe agent with badge ([A-Za-z0-9]+)/g;

// What one of the owner's receipts is called when it was written with no title of its own.
const UNTITLED: Record<OwnReceipt["kind"], string> = {
  decision: "Answered an approval",
  permission: "Changed an app's access",
  action: "Acted for you",
};

/**
 * One of the owner's receipts as a title a row can hold. A caller with a badge is "agent JyP9…RXqT", as it is for its
 * call, and any other identifier is cut to its two ends. The receipts page shows the title as written.
 */
function titleOf(receipt: OwnReceipt): string {
  const what = receipt.what.trim();
  if (!what) return UNTITLED[receipt.kind];
  return what
    .replace(BADGE_CALLER, (_whole, badge: string) => `agent ${shortOf(badge)}`)
    .replace(LONG_IDS, (id) => shortOf(id));
}

/** A receipt detail with every part that holds an identifier left out, for a card with no room for one. */
function withoutIds(detail: string): string | null {
  const kept = detail.split(" · ").filter((part) => !LONG_ID.test(part));
  return kept.length > 0 ? kept.join(" · ") : null;
}

/** Who or what decided one of the owner's own receipts, in a few words. */
function decidedBy(receipt: OwnReceipt, brief: boolean): string {
  const said = receipt.detail === null ? null : brief ? withoutIds(receipt.detail) : readable(receipt.detail);
  if (receipt.decided_by === "rule") return said ? `Rule: ${said}` : "By rule";
  if (receipt.kind === "permission") {
    if (receipt.detail === "removed") return "You removed access";
    // A permission written with any other detail is not about an app's access, so it is not called one.
    return receipt.detail === "granted" || receipt.detail === null ? "You granted access" : "You decided";
  }
  // Nothing waited for an approval here. The receipt's detail says how the owner decided it, in words that
  // follow "You": "asked in chat", "did this in the app", "proposed it, and Jordan Reed accepted".
  if (receipt.kind === "action") {
    const how = `You ${said ?? "asked for it"}`;
    return receipt.outcome === "failed" ? `${how}, and it failed` : how;
  }
  if (receipt.outcome === "declined") return "You declined";
  // The owner said yes and the action did not go through. Both halves are said.
  if (receipt.outcome === "failed") return "You approved, and it failed";
  return "You approved";
}

/**
 * The words a receipt is listed with. `brief` leaves the accounts, keys and digests a rule names out of `why`, for a
 * card too narrow to show them; the receipts page keeps them.
 */
export function wordsFor(receipt: Receipt, { brief = false }: { brief?: boolean } = {}): ReceiptWords {
  if (receipt.kind !== "call") {
    const group: ReceiptGroup = receipt.outcome === "refused" ? "refused" : receipt.decided_by;
    return { what: titleOf(receipt), why: decidedBy(receipt, brief), group };
  }
  const holder = receipt.person ? agentIdCaller(receipt.person) : null;
  // An Agent ID caller is never asked to pay: a persona with a price turns it away, and the line says that.
  if (holder && !receipt.allowed && receipt.reason === PAYMENT_REQUIRED) {
    return { what: `Turned away an agent of ${holder.whose}`, why: "Paid calls need a badge on Concordium", group: "refused" };
  }
  // Not a refusal: the caller showed who it is, and was asked for the owner's price before its call went on.
  if (!receipt.allowed && receipt.reason === PAYMENT_REQUIRED) {
    const who = receipt.agent ? `agent ${shortOf(receipt.agent.badge)}` : "a caller";
    return { what: `Asked ${who} to pay before its call`, why: "Rule: your price for a call", group: "rule" };
  }
  if (!receipt.allowed) {
    const [what, why] = REFUSALS[receipt.reason ?? ""] ?? ["Refused a call", receipt.reason ?? "No reason recorded"];
    return { what, why, group: "refused" };
  }
  if (holder) {
    return { what: `Let an agent of ${holder.whose} reach your replica`, why: `Rule: ${holder.rule}`, group: "rule" };
  }
  if (receipt.agent) {
    return {
      what: `Let agent ${shortOf(receipt.agent.badge)} reach your replica`,
      why: "Rule: verified owner on Concordium",
      group: "rule",
    };
  }
  switch (callDoor(receipt)) {
    case "peer":
      return { what: "Let a known agent reach your replica", why: "Rule: a token you issued", group: "rule" };
    case "public":
      return { what: "Answered a caller that showed no proof", why: "Rule: your door asks for none", group: "rule" };
    case "unchecked":
      // The gate can be set to stay open while Concordium is unreachable. Such a call went through unchecked.
      return { what: "Let a call through unchecked", why: "Concordium was unreachable", group: "rule" };
    default:
      // Saying less is right here: a door this build has no words for is not one of the doors it knows.
      return { what: "Let a call through", why: "The record does not say by which door", group: "rule" };
  }
}

/** How a call that was let in is shown: by the door it came through. */
export type CallDoor = "verified" | "agent-id" | "peer" | "public" | "unchecked" | "unknown";

/**
 * The door a call came through, from what the gate recorded and nothing else. "unchecked" only when the gate let
 * the call in and named no door at all, which it does only while it is set to stay open with Concordium
 * unreachable. A receipt from an API that does not pass the door on is "unknown", never a guess.
 */
export function callDoor(receipt: CallReceipt): CallDoor {
  if (receipt.agent) return "verified";
  if (receipt.person) return "agent-id";
  if (receipt.lane === "peer" || receipt.lane === "public") return receipt.lane;
  return receipt.lane === null ? "unchecked" : "unknown";
}
