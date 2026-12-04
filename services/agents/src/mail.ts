/**
 * The agent's mailbox (plan 4.6, stage S4): what an address, a mail and a send may be, how "known" is read from the
 * mail's authentication, and the two senders the body uses (the API's event route, and the Email Service binding).
 * The body (AgentBody) keeps the mailbox and decides; the incoming handler (src/mail-in.ts) and the routes
 * (src/mail-handlers.ts) read every input through this module, so each one is judged the same way everywhere.
 *
 * Every address is <name>@MAIL_DOMAIN, and MAIL_DOMAIN is set in wrangler.jsonc only. Everything a mail carries is
 * the sender's own words: it is cut, cleaned and kept as data, and never decides anything here but "known or held".
 */

import { isWellFormedName } from "./names";
import { DEFAULT_TIMEOUT_MS, type ApiBinding } from "./level-source";
import { deliveryOf, type Delivery } from "./schedules";

/*
 * Incoming mail larger than this is refused at the door. The mailbox keeps only an excerpt of the text, never
 * attachments, and the whole message is parsed in the Worker's memory; 2 MiB holds any text or HTML mail with small
 * inline images, and a sender of something bigger is told at once instead of the mail vanishing. The platform's own
 * limit is 25 MiB (email-service/platform/limits).
 */
export const MAX_MAIL_BYTES = 2 * 1024 * 1024;
/* What the mailbox keeps of a mail's text, in code points: enough to read a personal mail, small enough for a turn. */
export const MAX_EXCERPT_CHARS = 4000;
export const MAX_SUBJECT_CHARS = 300;
/* RFC 5321 limits a path to 256 octets with its brackets, so an address is at most 254, and a local part at most 64. */
export const MAX_ADDRESS_CHARS = 254;
/* The owner's known senders. A list longer than this is a contact book, which "known" is not meant to be. */
export const MAX_KNOWN_SENDERS = 100;
/*
 * Mail rows kept per body. Anyone can send held mail, so held and done mail go first, oldest first. Mail the owner has
 * not marked done from a known sender with DMARC passing (known, or held for the level or a Stop) goes only once the
 * mailbox holds nothing else, so a flood of strangers' mail cannot push it out; a held mail never reaches the brain,
 * so the mailbox is its only copy.
 */
export const MAILBOX_KEPT = 500;
/*
 * Held-mail notices posted to the API per agent per clock hour. Each one writes a receipt the owner reads, and anyone
 * can send held mail, so without a limit a flood of it fills the owner's receipts. 20 an hour is more than strangers
 * write to one person, and holds a flood to 480 receipts a day. Mail past the limit is still kept for the owner with
 * no notice; the next notice that goes out carries how many had none (HeldMailNotice.unreported), and when no held
 * mail comes, the next hour starts with the newest of them posting its own notice with that count.
 */
export const HELD_NOTICES_PER_HOUR = 20;
/*
 * Mail held for its sender (not on the owner's list) kept per sender address in the last hour. A person writing to
 * someone they do not know sends a few mails an hour at most; 10 leaves room for a short back-and-forth and stops one
 * address, a mail loop or an auto-reply among them, from taking the mailbox. Past it the sender's mail is refused with
 * the same reason as every other refusal from a live body (REJECT_NO_MAILBOX). A From address is the sender's own
 * word, so this bounds one address, not a flood from many: the trim order and the notice limit above hold for that.
 * Mail that passed DMARC counts only the address's mail that passed too, so forged mail cannot use up a real sender's
 * room.
 */
export const HELD_PER_SENDER_PER_HOUR = 10;
export const MAX_LIST_LIMIT = 100;
/* What one sent mail may say, in code points. A personal mail, not a newsletter. */
export const MAX_SEND_TEXT_CHARS = 10_000;
/* Threading: the message ids of earlier mail in the thread kept per mail, the newest last. */
export const MAX_THREAD_REFS = 20;
/* Email Service caps a header value at 2,048 bytes (email-service/api/send-emails/workers-api); References stays under. */
const MAX_REFERENCES_BYTES = 2000;

/*
 * The reasons a refused mail's sender sees in the bounce. Unknown, half-made, switched-off and malformed names all get
 * the same one, so this Worker's bounce never tells which of those an address is. That holds only among addresses
 * that reach the Worker: an address with no Email Routing rule is refused by Email Routing with its own reply
 * (README, "Mail: what to set up at deploy").
 */
export const REJECT_NO_MAILBOX = "No such mailbox";
export const REJECT_TOO_LARGE = "Message too large for this mailbox: 2 MiB at most";
export const REJECT_UNREADABLE = "Message could not be read";

/** The authserv-id of the Authentication-Results field Email Routing adds (email-service/api/route-emails/email-handler). */
export const ROUTING_AUTHSERV_ID = "mx.cloudflare.net";

export const DMARC_RESULTS = ["pass", "fail", "none", "temperror", "permerror", "unavailable"] as const;
/** RFC 8601's DMARC results, and `unavailable` when the platform's own result could not be read. */
export type DmarcResult = (typeof DMARC_RESULTS)[number];

export const MAIL_STATES = ["held", "known", "done"] as const;
/** held: kept for the owner, never sent to the brain. known: sent to the brain. done: the owner is finished with it. */
export type MailState = (typeof MAIL_STATES)[number];

/* Matches printable ASCII without space: the only characters an address in the mailbox's rules can have. */
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;

/*
 * Matches a plain mail address in lower case: a local part of 1 to 64 characters made of a-z 0-9 _ % + - in runs
 * joined by single dots (no dot at either end), "@", then a domain of dot-separated labels of a-z 0-9 and inner
 * hyphens, ending in a label of 2 to 63 letters. The lookaheads hold the whole to 3..254 and the local part to 64. No
 * quoted local part, comment, IP literal or non-ASCII letter: an address that needs one is never "known" and is not
 * sent to.
 */
const ADDRESS_PATTERN =
  /^(?=.{3,254}$)(?=[^@]{1,64}@)[a-z0-9_%+-]+(?:\.[a-z0-9_%+-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/*
 * Matches one message id as RFC 5322 writes it: "<", 1 to 250 printable ASCII characters other than "<" and ">"
 * (0x3c and 0x3e), then ">". Global, to find every id in a References field.
 */
const MESSAGE_ID_GLOBAL = /<[\x21-\x3b\x3d\x3f-\x7e]{1,250}>/g;
/* The same as MESSAGE_ID_GLOBAL, for a whole field that must be exactly one id. */
const MESSAGE_ID_EXACT = /^<[\x21-\x3b\x3d\x3f-\x7e]{1,250}>$/;

/*
 * Matches a UTF-16 surrogate that is not half of a pair. Decoded mail text should hold none, but one would make the
 * row unreadable as UTF-8 to the API, so each becomes U+FFFD.
 */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
/* The same as LONE_SURROGATE without the global flag, for test(): a global pattern keeps its position between calls. */
const HAS_LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/* Matches the C0 controls but tab and line feed, DEL and the C1 controls: nothing a reader can see. */
const INVISIBLE_CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
/* Matches every control character, tab and line breaks included, for one-line fields. */
const ANY_CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
/* Matches a run of whitespace, to make a one-line field single-spaced. */
const WHITESPACE_RUN = /\s+/g;
/* Matches three or more line breaks (spaces between them allowed), which a paragraph break of two replaces. */
const BLANK_LINES = /\n[ \t]*(?:\n[ \t]*){2,}/g;
/* Matches a CRLF or a lone CR, the line ends a mail may use, so the excerpt has LF only. */
const CARRIAGE_RETURN = /\r\n?/g;
/* Matches one or more runs of whitespace, to split the head of an Authentication-Results field into its words. */
const SPACES = /\s+/;
/* Matches an authres-version: digits only (RFC 8601 2.2). */
const VERSION = /^\d+$/;

/** An address as the mailbox keeps it: lower case (ASCII only), or null when it is not a plain address. */
export function parseAddress(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  // ASCII is checked before lower-casing: toLowerCase maps some non-ASCII letters onto ASCII (the Kelvin sign onto
  // "k"), which would let a look-alike address read as a listed one.
  if (!PRINTABLE_ASCII.test(trimmed)) return null;
  const address = trimmed.toLowerCase();
  return ADDRESS_PATTERN.test(address) ? address : null;
}

/**
 * The agent a mail is for, from its envelope recipient: the domain must be MAIL_DOMAIN, the local part is lower-cased
 * and anything from its first "+" is a tag the owner may hand out (ada+shop@...), then it must be a well-formed name
 * by the body's own rule (src/names.ts). Null for anything else; the caller rejects it like an unknown name.
 */
export function nameForRecipient(recipient: string, mailDomain: string | undefined): string | null {
  if (mailDomain === undefined || mailDomain === "") return null;
  const trimmed = recipient.trim();
  if (!PRINTABLE_ASCII.test(trimmed)) return null;
  const at = trimmed.lastIndexOf("@");
  if (at <= 0) return null;
  if (trimmed.slice(at + 1).toLowerCase() !== mailDomain.toLowerCase()) return null;
  const local = trimmed.slice(0, at).toLowerCase();
  const plus = local.indexOf("+");
  const name = plus === -1 ? local : local.slice(0, plus);
  return isWellFormedName(name) ? name : null;
}

/** The agent's own address: the only From any of its mail ever has. */
export function agentAddress(name: string, mailDomain: string): string {
  return `${name}@${mailDomain.toLowerCase()}`;
}

/** Text with no lone surrogate and no invisible control; tabs and line feeds stay. */
function visibleText(text: string): string {
  return text.replace(LONE_SURROGATE, "�").replace(INVISIBLE_CONTROLS, "");
}

/** At most `max` code points of `text`, and whether anything was cut. */
function cut(text: string, max: number): { readonly text: string; readonly truncated: boolean } {
  const points = [...text];
  return points.length <= max ? { text, truncated: false } : { text: points.slice(0, max).join(""), truncated: true };
}

/** A subject as kept and shown: one line, single-spaced, at most MAX_SUBJECT_CHARS. */
export function cleanSubject(value: unknown): string {
  if (typeof value !== "string") return "";
  const line = value.replace(LONE_SURROGATE, "�").replace(ANY_CONTROL, " ").replace(WHITESPACE_RUN, " ").trim();
  return cut(line, MAX_SUBJECT_CHARS).text;
}

/** The excerpt of a mail's text the mailbox keeps: visible text, paragraphs kept, at most MAX_EXCERPT_CHARS. */
export function excerptOf(text: string): { readonly text: string; readonly truncated: boolean } {
  const visible = visibleText(text.replace(CARRIAGE_RETURN, "\n"))
    .replace(BLANK_LINES, "\n\n")
    .trim();
  return cut(visible, MAX_EXCERPT_CHARS);
}

/*
 * Matches a <script> or <style> element with everything inside it, any case, across lines: neither is text a reader
 * sees.
 */
const HIDDEN_ELEMENTS = /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
/* Matches a <br>, or the end of a block element (p, div, li, tr, h1-h6), where a line break stands in the text. */
const LINE_BREAK_TAGS = /<br\b[^>]*>|<\/(?:p|div|li|tr|h[1-6])\s*>/gi;
/* Matches any other tag or HTML comment, which leaves nothing in the text. */
const ANY_TAG = /<!--[\s\S]*?-->|<[^>]*>/g;
/* Matches the five named entities and &nbsp; that plain text needs back, and decimal or hex character references. */
const ENTITY = /&(amp|lt|gt|quot|apos|nbsp|#\d{1,7}|#x[0-9a-f]{1,6});/gi;
const NAMED_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
/* Matches a line break with any spaces or tabs on either side, which removed tags and markup indentation leave behind. */
const PADDED_LINE_BREAK = /[ \t]*\n[ \t]*/g;

/**
 * Plain text of an HTML-only mail, for its excerpt. Rough on purpose: it is read by the owner and, for known mail, by
 * the brain as untrusted data, and nothing here is ever rendered as HTML.
 */
export function textOfHtml(html: string): string {
  return html
    .replace(HIDDEN_ELEMENTS, " ")
    .replace(LINE_BREAK_TAGS, "\n")
    .replace(ANY_TAG, "")
    .replace(ENTITY, (_whole: string, entity: string) => decodeEntity(entity))
    .replace(PADDED_LINE_BREAK, "\n");
}

function decodeEntity(entity: string): string {
  const named = NAMED_ENTITIES[entity.toLowerCase()];
  if (named !== undefined) return named;
  const hex = entity[1] === "x" || entity[1] === "X";
  const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
  // A reference outside Unicode, or to a surrogate or NUL, stands for nothing a reader could see.
  if (!Number.isSafeInteger(code) || code < 1 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "�";
  return String.fromCodePoint(code);
}

/** A Message-ID field, when it is exactly one id; anything else is dropped rather than echoed into a reply. */
export function parseMessageId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return MESSAGE_ID_EXACT.test(trimmed) ? trimmed : null;
}

/** The message ids of a References field, the newest MAX_THREAD_REFS of them. */
export function parseThreadRefs(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return (value.match(MESSAGE_ID_GLOBAL) ?? []).slice(-MAX_THREAD_REFS);
}

/**
 * The threading headers of a reply to a mail with `messageId` and earlier `refs` (RFC 5322 3.6.4): In-Reply-To names
 * that mail, References carries the thread with it last. Oldest ids are dropped first to stay under the header cap.
 */
export function replyHeaders(messageId: string | null, refs: readonly string[]): Record<string, string> {
  if (messageId === null) return {};
  const chain = [...refs.filter((ref) => ref !== messageId), messageId];
  const encoder = new TextEncoder();
  while (chain.length > 1 && encoder.encode(chain.join(" ")).length > MAX_REFERENCES_BYTES) chain.shift();
  return { "In-Reply-To": messageId, References: chain.join(" ") };
}

// ---- Authentication-Results (RFC 8601) ----

/** One header field as postal-mime gives it: lower-case name, value unfolded. */
export interface HeaderField {
  readonly key: string;
  readonly value: string;
}

/**
 * The DMARC result Email Routing reached for this mail, for the one From address the mail has. Read from the first
 * Authentication-Results field only, and only when its authserv-id is mx.cloudflare.net: Email Routing adds its field
 * on top, and every field below it is the sender's own (email-service/api/route-emails/email-handler, "Do not search
 * later fields for a match"). A field that is missing, does not parse or names another service: `unavailable`.
 */
export function dmarcOf(headers: readonly HeaderField[], fromAddress: string | null): DmarcResult {
  const first = headers.find((header) => header.key === "authentication-results");
  if (first === undefined) return "unavailable";
  return dmarcOfField(first.value, fromAddress);
}

/** One Authentication-Results field's DMARC result. Exported for tests. */
export function dmarcOfField(value: string, fromAddress: string | null): DmarcResult {
  const bare = withoutComments(value);
  if (bare === null) return "unavailable";
  const parts = splitOutsideQuotes(bare, ";");
  const head = (parts[0] ?? "").trim().split(SPACES);
  // authserv-id, then an optional version number (RFC 8601 2.2).
  if (head.length > 2 || head[0]?.toLowerCase() !== ROUTING_AUTHSERV_ID) return "unavailable";
  if (head.length === 2 && !VERSION.test(head[1] ?? "")) return "unavailable";
  const results: { result: string; headerFrom: string | null }[] = [];
  for (const part of parts.slice(1)) {
    const resinfo = parseResinfo(part);
    if (resinfo !== null && resinfo.method === "dmarc") results.push(resinfo);
  }
  if (results.length === 0) return "none";
  // Fail closed: every DMARC result in the field must pass, and must name the From domain as the one it judged.
  // Security: a pass that names no domain could be about another address than the one postal-mime read from a
  // malformed From ("Victim <v@good.example> (x) <a@evil.example>"), so it never counts as a pass for that address.
  const fromDomain = fromAddress === null ? null : fromAddress.slice(fromAddress.lastIndexOf("@") + 1);
  for (const { result, headerFrom } of results) {
    if (result !== "pass") return isDmarcResult(result) ? result : "unavailable";
    if (headerFrom === null || headerFrom !== fromDomain) return "unavailable";
  }
  return "pass";
}

function isDmarcResult(value: string): value is DmarcResult {
  return (DMARC_RESULTS as readonly string[]).includes(value);
}

/*
 * Matches the start of one resinfo (RFC 8601 2.2): a method name, an optional "/version", "=", and the result, with
 * optional space around "=". Captures method and result.
 */
const RESINFO_START = /^\s*([a-z0-9][a-z0-9_-]*)(?:\s*\/\s*\d+)?\s*=\s*([a-z0-9_-]+)/i;
/* Matches a header.from property anywhere in a resinfo, with its value up to the next space. Captures the value. */
const HEADER_FROM_PROPERTY = /(?:^|\s)header\.from\s*=\s*("?)([^\s";]+)\1/i;

function parseResinfo(part: string): { readonly method: string; readonly result: string; readonly headerFrom: string | null } | null {
  const start = RESINFO_START.exec(part);
  if (start === null) return null;
  const from = HEADER_FROM_PROPERTY.exec(part);
  return {
    method: (start[1] ?? "").toLowerCase(),
    result: (start[2] ?? "").toLowerCase(),
    headerFrom: from === null ? null : (from[2] ?? "").toLowerCase(),
  };
}

/** The field without its comments (RFC 5322 CFWS), quoted strings kept as they are. Null when the parentheses do not close. */
function withoutComments(value: string): string | null {
  let out = "";
  let depth = 0;
  let quoted = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index] ?? "";
    if (char === "\\" && (quoted || depth > 0)) {
      // An escaped character is part of the quoted string or comment it is in.
      if (depth === 0) out += char + (value[index + 1] ?? "");
      index += 1;
      continue;
    }
    if (depth === 0 && char === '"') quoted = !quoted;
    if (!quoted && char === "(") {
      depth += 1;
      out += " ";
      continue;
    }
    if (!quoted && char === ")") {
      if (depth === 0) return null;
      depth -= 1;
      continue;
    }
    if (depth === 0) out += char;
  }
  return depth === 0 && !quoted ? out : null;
}

function splitOutsideQuotes(value: string, separator: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index] ?? "";
    if (char === "\\" && quoted) {
      current += char + (value[index + 1] ?? "");
      index += 1;
      continue;
    }
    if (char === '"') quoted = !quoted;
    if (char === separator && !quoted) {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts;
}

// ---- What the body is given and gives back ----

/** One incoming mail as the handler read it (src/mail-in.ts). Everything but `size` and `dmarc` is the sender's. */
export interface IncomingMail {
  /** The one address in the From field, lower case; null when the field is missing, repeated or not one plain address. */
  readonly fromAddress: string | null;
  /** The envelope sender, shown only when the From field gives no address. */
  readonly envelopeFrom: string | null;
  readonly subject: string;
  readonly excerpt: string;
  readonly excerptTruncated: boolean;
  readonly messageId: string | null;
  readonly threadRefs: readonly string[];
  readonly dmarc: DmarcResult;
  readonly size: number;
}

export const HELD_REASONS = ["sender", "dmarc", "level", "stopped"] as const;
/**
 * Why a mail was held. sender: the From address is not on the owner's list (or there is none). dmarc: it is on the
 * list but DMARC did not pass. level: below a verified owner. stopped: the owner pressed Stop now.
 */
export type HeldReason = (typeof HELD_REASONS)[number];

export const DELIVERIES = ["sent", "retrying", "failed", "refused"] as const;
/**
 * What reaching the API came to: the brain's event for known mail, the receipt notice for held mail. sent: the API
 * took it (or had before). retrying: one more try is set. failed: no try left. refused: the API, or the body's own
 * check before the retry, turned it down.
 */
export type MailDelivery = (typeof DELIVERIES)[number];

/** A mail as the mailbox lists it. */
export interface MailRecord {
  readonly id: string;
  readonly receivedAt: number;
  /** The From address, or the envelope sender when the From field gives none; empty when neither does. */
  readonly from: string;
  readonly subject: string;
  readonly excerpt: string;
  readonly excerptTruncated: boolean;
  readonly dmarc: DmarcResult;
  readonly arrivedAs: "held" | "known";
  readonly state: MailState;
  readonly heldReason: HeldReason | null;
  readonly delivery: MailDelivery | null;
}

/** A send, as the route read it; the body judges the level, the cap and the thread. */
export interface SendRequest {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  /** The mailbox id of the mail this answers, for its threading headers. */
  readonly inReplyTo: string | null;
  /** The API's id for this one send: a second request with it never sends again. */
  readonly sendId: string;
  /** The From address the owner was shown. The body sends only when its own address is still exactly this. */
  readonly from: string;
}

export type SendInputProblem =
  | "to_invalid"
  | "subject_invalid"
  | "text_invalid"
  | "in_reply_to_invalid"
  | "send_id_invalid"
  | "from_invalid";

/*
 * Matches an id as crypto.randomUUID writes it (and as the API sends one): 8-4-4-4-12 lowercase hex digits.
 */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isMailId(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

/**
 * A send as the API asked for it. One recipient, a plain address, never a list. The subject is one line with no
 * control character, so it cannot carry a header of its own; the text is not blank and has no NUL.
 */
export function parseSendRequest(fields: {
  readonly to: unknown;
  readonly subject: unknown;
  readonly text: unknown;
  readonly inReplyTo: unknown;
  readonly sendId: unknown;
  readonly from: unknown;
}): { readonly ok: true; readonly request: SendRequest } | { readonly ok: false; readonly reason: SendInputProblem } {
  // A list, or a string naming two addresses, is not one plain address: parseAddress refuses both.
  const to = parseAddress(fields.to);
  if (to === null) return { ok: false, reason: "to_invalid" };
  const from = parseAddress(fields.from);
  if (from === null) return { ok: false, reason: "from_invalid" };
  const { subject, text, inReplyTo, sendId } = fields;
  if (typeof subject !== "string" || subject.trim() === "" || subject !== cleanSubject(subject)) {
    return { ok: false, reason: "subject_invalid" };
  }
  if (typeof text !== "string" || text.trim() === "" || text.includes("\0") || HAS_LONE_SURROGATE.test(text)) {
    return { ok: false, reason: "text_invalid" };
  }
  if ([...text].length > MAX_SEND_TEXT_CHARS) return { ok: false, reason: "text_invalid" };
  if (inReplyTo !== undefined && inReplyTo !== null && !isMailId(inReplyTo)) return { ok: false, reason: "in_reply_to_invalid" };
  if (!isMailId(sendId)) return { ok: false, reason: "send_id_invalid" };
  return { ok: true, request: { to, subject, text, inReplyTo: isMailId(inReplyTo) ? inReplyTo : null, sendId, from } };
}

/** The owner's known senders as sent: a list of plain addresses, each once, at most MAX_KNOWN_SENDERS. */
export function parseKnownSenders(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_KNOWN_SENDERS) return null;
  const addresses: string[] = [];
  for (const item of value) {
    const address = parseAddress(item);
    if (address === null) return null;
    if (!addresses.includes(address)) addresses.push(address);
  }
  return addresses.sort();
}

// ---- To the API: the brain's event for known mail, the receipt notice for held mail ----

/** POST /internal/agents/events with kind "mail", served by services/api/api/agent_events.py. */
export interface MailEvent {
  readonly user_id: string;
  readonly name: string;
  readonly kind: "mail";
  readonly mail_id: string;
  readonly from: string;
  readonly subject: string;
  readonly excerpt: string;
  /** When the mail arrived, the same on the retry: the API runs one mail once. */
  readonly received_at: string;
}

/** POST /internal/agents/mail-held, served by services/api/api/agent_events.py: a receipt only, never a turn. */
export interface HeldMailNotice {
  readonly user_id: string;
  readonly name: string;
  readonly mail_id: string;
  readonly from: string;
  readonly subject: string;
  readonly received_at: string;
  /**
   * How many held mails before this one got no notice (HELD_NOTICES_PER_HOUR). Sent only when there were some, so
   * every other notice keeps the form the API has always read.
   */
  readonly unreported?: number;
}

/** Where mail is reported. Replaceable on the body so tests stand in for the API. */
export interface MailEvents {
  /** A known sender's mail, for one turn of the brain. */
  send(event: MailEvent): Promise<Delivery>;
  /** A held mail, for the owner's receipt. Nothing in it reaches the brain. */
  reportHeld(notice: HeldMailNotice): Promise<Delivery>;
}

/* A service binding sends every request to the bound Worker whatever the host says (as in src/level-source.ts). */
const EVENTS_URL = "https://api.internal/internal/agents/events";
const HELD_URL = "https://api.internal/internal/agents/mail-held";

export interface HttpMailEventsOptions {
  readonly api: ApiBinding;
  readonly apiKey: string | undefined;
  readonly timeoutMs?: number;
}

/**
 * Posts over the API's service binding with the body's own API key, as the schedule events are posted
 * (src/schedules.ts, HttpScheduleEvents): no redirect followed, DEFAULT_TIMEOUT_MS at most, the answer read from the
 * status alone (deliveryOf). Never throws.
 */
export class HttpMailEvents implements MailEvents {
  readonly #api: ApiBinding;
  readonly #apiKey: string | undefined;
  readonly #timeoutMs: number;

  constructor(options: HttpMailEventsOptions) {
    this.#api = options.api;
    this.#apiKey = options.apiKey;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  send(event: MailEvent): Promise<Delivery> {
    return this.#post(EVENTS_URL, event);
  }

  reportHeld(notice: HeldMailNotice): Promise<Delivery> {
    return this.#post(HELD_URL, notice);
  }

  async #post(url: string, body: MailEvent | HeldMailNotice): Promise<Delivery> {
    // No key is a deploy without its secret: trying again in a minute cannot add one.
    if (this.#apiKey === undefined || this.#apiKey.length === 0) {
      return { ok: false, refused: false, retryable: false, reason: "no_api_key" };
    }
    let response: Response;
    try {
      response = await this.#api.fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.#apiKey}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        // A redirect would carry the key to wherever it points; the contract has none, so any 3xx is a failure.
        redirect: "manual",
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      return { ok: false, refused: false, retryable: true, reason: timedOut ? "timeout" : "network", cause: error };
    }
    await response.body?.cancel();
    return deliveryOf(response.status);
  }
}

// ---- Out: the Email Service binding ----

/** One owner-approved mail, as the body hands it to the sender. */
export interface OutgoingMail {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly headers: Readonly<Record<string, string>>;
}

export type MailSendOutcome =
  | { readonly ok: true; readonly messageId: string }
  /**
   * Not sent. `definite`: the service refused it (an error with an E_ code, or a malformed argument), so nothing left.
   * Otherwise the call failed in a way that does not say, and the mail may have gone.
   */
  | { readonly ok: false; readonly definite: boolean; readonly code: string; readonly cause?: unknown };

/** Where an approved mail goes. Replaceable on the body so tests stand in for the binding. */
export interface MailSender {
  /** False when there is nothing to send through: the send route then answers 503 and counts nothing. */
  readonly configured: boolean;
  send(mail: OutgoingMail): Promise<MailSendOutcome>;
}

/* Matches an Email Service error code: "E_" then upper-case letters and underscores (workers-api, error table). */
const SERVICE_ERROR_CODE = /^E_[A-Z_]+$/;

/** Sends through the `send_email` binding (email-service/api/send-emails/workers-api). Never throws. */
export class BindingMailSender implements MailSender {
  readonly #binding: SendEmail | undefined;

  constructor(binding: SendEmail | undefined) {
    this.#binding = binding;
  }

  get configured(): boolean {
    return this.#binding !== undefined;
  }

  async send(mail: OutgoingMail): Promise<MailSendOutcome> {
    if (this.#binding === undefined) return { ok: false, definite: true, code: "not_configured" };
    try {
      const result = await this.#binding.send({
        from: mail.from,
        to: mail.to,
        subject: mail.subject,
        text: mail.text,
        headers: { ...mail.headers },
      });
      return { ok: true, messageId: result.messageId };
    } catch (error) {
      const code = error instanceof Error ? Reflect.get(error, "code") : undefined;
      if (typeof code === "string" && SERVICE_ERROR_CODE.test(code)) return { ok: false, definite: true, code, cause: error };
      // The docs: a malformed argument throws a TypeError with no code. Nothing was sent.
      if (error instanceof TypeError) return { ok: false, definite: true, code: "malformed", cause: error };
      return { ok: false, definite: false, code: "unknown", cause: error };
    }
  }
}
