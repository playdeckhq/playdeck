/**
 * The owner's view of their agent's mailbox (services/api/api/agent_mail.py). The API finds the owner's agent from the
 * sign-in, so nothing here names an agent.
 *
 * A mail's sender, subject and text are the sender's own words. The page shows them as text, never as markup.
 */
import { apiGet, apiPost, apiPut } from "./api";

export const MAIL_STATES = ["held", "known", "done"] as const;
/** held: kept for the owner, never read by the agent. known: read by the agent. done: the owner is finished with it. */
export type MailState = (typeof MAIL_STATES)[number];

/** Why a mail was held (services/agents/src/mail.ts, HELD_REASONS). */
export type HeldReason = "sender" | "dmarc" | "level" | "stopped";

export interface AgentMail {
  id: string;
  /** Unix milliseconds. */
  received_at: number;
  /** The sender's address, or "" when the mail named none. */
  from: string;
  subject: string;
  /** The start of the text, at most 4000 characters. */
  excerpt: string;
  excerpt_truncated: boolean;
  arrived_as: "held" | "known";
  state: MailState;
  held_reason: HeldReason | null;
  /** What came of handing a known mail to the agent (and of a held one's receipt). Null while it is being handed. */
  delivery: MailDelivery | null;
}

export type MailDelivery = "sent" | "retrying" | "failed" | "refused";

export interface Mailbox {
  name: string;
  /** Null where mail is not switched on. */
  address: string | null;
  /** How many mails are held now. */
  held: number;
  /** Newest first. */
  mail: AgentMail[];
}

export interface KnownSenders {
  name: string;
  known_senders: string[];
  limit: number;
}

// ── Calls ───────────────────────────────────────────────────────────

export function getMailbox(): Promise<Mailbox> {
  return apiGet<Mailbox>("/api/agent/mail", { noCache: true });
}

export function setMailState(id: string, state: MailState): Promise<{ name: string; mail: AgentMail }> {
  return apiPost<{ name: string; mail: AgentMail }>(`/api/agent/mail/${encodeURIComponent(id)}/state`, { state });
}

export function getKnownSenders(): Promise<KnownSenders> {
  return apiGet<KnownSenders>("/api/agent/mail/known-senders", { noCache: true });
}

export function putKnownSenders(senders: string[]): Promise<KnownSenders> {
  return apiPut<KnownSenders>("/api/agent/mail/known-senders", { known_senders: senders });
}

// ── Addresses ───────────────────────────────────────────────────────

/* Matches printable ASCII without space: the only characters a known sender's address can have. */
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;
/*
 * Matches a plain mail address in lower case, the body's own rule (services/agents/src/mail.ts, ADDRESS_PATTERN): a
 * local part of 1 to 64 characters made of a-z 0-9 _ % + - in runs joined by single dots, "@", then dot-separated
 * labels of a-z 0-9 and inner hyphens ending in a label of 2 to 63 letters; 3 to 254 characters in all.
 */
const ADDRESS =
  /^(?=.{3,254}$)(?=[^@]{1,64}@)[a-z0-9_%+-]+(?:\.[a-z0-9_%+-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * One plain address as the body keeps it, lower-cased, or null. ASCII is checked before lower-casing, as the body does:
 * toLowerCase maps some other letters onto ASCII ones, which would let a look-alike pass as a listed sender.
 */
export function plainAddress(value: string): string | null {
  const trimmed = value.trim();
  if (!PRINTABLE_ASCII.test(trimmed)) return null;
  const address = trimmed.toLowerCase();
  return ADDRESS.test(address) ? address : null;
}

export function withSender(senders: readonly string[], address: string): string[] {
  return [...new Set([...senders, address])].sort();
}

export function withoutSender(senders: readonly string[], address: string): string[] {
  return senders.filter((sender) => sender !== address);
}

// ── Words ───────────────────────────────────────────────────────────

export const HELD_WORDS: Record<HeldReason, string> = {
  sender: "Not one of your known senders",
  dmarc: "From a known sender's address, but the sender could not be confirmed",
  level: "Held until you verify as the owner",
  stopped: "Held while your agent was stopped",
};

/** How a known mail's hand-over to the agent went. */
export const DELIVERY_WORDS: Record<MailDelivery, { words: string; pill: string }> = {
  sent: { words: "Given to your agent", pill: "pd-pill pd-pill--ok" },
  retrying: { words: "Trying again", pill: "pd-pill pd-pill--wait" },
  failed: { words: "Did not reach your agent", pill: "pd-pill pd-pill--stop" },
  refused: { words: "Not given to your agent", pill: "pd-pill pd-pill--stop" },
};

export function receivedWords(ms: number): string {
  return new Date(ms).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}
