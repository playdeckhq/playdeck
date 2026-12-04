/**
 * Mail in (plan 4.6, stage S4): the Worker's email() handler. Email Routing sends each agent's address on MAIL_DOMAIN
 * here through a routing rule of its own (README, "Mail: what to set up at deploy"); catch-all rules work on an apex
 * only (email-routing/setup/subdomains), and the apex keeps its own MX records.
 *
 * Order, so this handler's refusal never tells which of the addresses that reach it exist. An address with no routing
 * rule never reaches it: Email Routing refuses that one with its own reply (README, "Mail: what to set up at deploy").
 *
 * 1. Size, before anything else: every address is answered the same way.
 * 2. The address's form: MAIL_DOMAIN, and a well-formed name once lower-cased with any "+tag" dropped (src/names.ts).
 * 3. The message is parsed, before the directory is read: an unreadable mail gets the same answer at every address.
 * 4. The directory: an unknown, half-made or switched-off name gets the same answer as a malformed one.
 * 5. The body keeps the mail and decides known or held (AgentBody.receiveMail), or refuses a stranger's address that
 *    has sent too much held mail this hour, with the same answer as an unknown name.
 *
 * Every refusal is a permanent 5xx (message.setReject). A failure that can pass (the directory or the body not
 * answering) is thrown, so the sending server tries again later (email-service/api/route-emails/email-handler, "Use
 * setReject() only for intentional permanent rejections").
 */

import PostalMime, { addressParser, type Email } from "postal-mime";
import type { ReceiveOutcome } from "./body";
import { findByName } from "./directory";
import type { Env } from "./env";
import { bodyOf } from "./handlers";
import { logError, logInfo, logWarning } from "./log";
import {
  MAX_MAIL_BYTES,
  REJECT_NO_MAILBOX,
  REJECT_TOO_LARGE,
  REJECT_UNREADABLE,
  cleanSubject,
  dmarcOf,
  excerptOf,
  nameForRecipient,
  parseAddress,
  parseMessageId,
  parseThreadRefs,
  textOfHtml,
  type IncomingMail,
} from "./mail";

/*
 * Parser bounds well inside postal-mime's defaults (types.d.ts, PostalMimeOptions): a personal mail of at most 2 MiB
 * needs neither 256 levels of nesting nor 10,000 parts, and a message built to exhaust the parser is refused as
 * unreadable instead of holding the Worker's memory and CPU.
 */
const PARSE_OPTIONS = {
  maxNestingDepth: 20,
  maxPartCount: 200,
  maxHeadersSize: 256 * 1024,
  maxRfc822NestingDepth: 2,
  maxForwardedAddresses: 200,
} as const;

/** What the handler needs of the platform's message: the envelope, the stream, its size and the refusal. */
export type IncomingMessage = Pick<ForwardableEmailMessage, "from" | "to" | "raw" | "rawSize" | "setReject">;

export type MailInOutcome = "kept" | "rejected";

/** The email() handler's work. Returns what became of the message; throws only for a failure that can pass. */
export async function handleIncomingMail(message: IncomingMessage, env: Env): Promise<MailInOutcome> {
  if (!Number.isSafeInteger(message.rawSize) || message.rawSize > MAX_MAIL_BYTES) {
    return reject(message, REJECT_TOO_LARGE, "too_large");
  }
  const name = nameForRecipient(message.to, env.MAIL_DOMAIN);
  if (name === null) return reject(message, REJECT_NO_MAILBOX, "no_mailbox");

  const email = await parse(message);
  if (email === null) return reject(message, REJECT_UNREADABLE, "unreadable");

  const entry = await findByName(env.DIRECTORY, name);
  if (entry === null || entry.state !== "active") return reject(message, REJECT_NO_MAILBOX, "no_mailbox");

  const incoming = readMail(email, message, message.rawSize);
  const outcome: ReceiveOutcome = await (await bodyOf(env, name)).receiveMail(incoming);
  // A sender over its held-mail limit gets the same reason as every other refusal, so the bounce says nothing of the
  // limit or of this mailbox (src/mail.ts, HELD_PER_SENDER_PER_HOUR); only the log tells the two apart.
  if (!outcome.ok) return reject(message, REJECT_NO_MAILBOX, outcome.reason === "flood" ? "sender_flood" : "no_mailbox");
  logInfo("mail_in", { name, state: outcome.state, duplicate: outcome.duplicate, dmarc: incoming.dmarc });
  return "kept";
}

function reject(message: IncomingMessage, reason: string, why: string): MailInOutcome {
  message.setReject(reason);
  // Never the address: it is the sender's guess, and logging every guess would fill the log with them.
  logWarning("mail_in_rejected", { why });
  return "rejected";
}

/**
 * The parsed message, or null when it cannot be read as mail. Only postal-mime's own refusals (an error with one of
 * its codes) mean the message is malformed; any other error is a stream or runtime failure, and is thrown.
 */
async function parse(message: IncomingMessage): Promise<Email | null> {
  try {
    // message.raw is a single-use stream (email-handler, "Parse incoming email"): it is read here once, and only here.
    return await PostalMime.parse(message.raw, PARSE_OPTIONS);
  } catch (error) {
    if (isParserRefusal(error)) {
      logError("mail_in_unreadable", error);
      return null;
    }
    throw new Error("reading an incoming mail failed", { cause: error });
  }
}

/* The codes postal-mime 4.2.1 sets on the errors it throws for a message it will not read (dist/esm/errors.d.ts). */
const PARSER_REFUSALS: ReadonlySet<string> = new Set([
  "EINVALIDINPUT",
  "EMAXNESTINGDEPTH",
  "EMAXHEADERSIZE",
  "EMAXPARTCOUNT",
  "EMAXFORWARDEDADDRESSES",
]);

function isParserRefusal(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = Reflect.get(error, "code");
  return typeof code === "string" && PARSER_REFUSALS.has(code);
}

/** Everything the body keeps of a mail, cut and cleaned (src/mail.ts). */
function readMail(email: Email, message: IncomingMessage, size: number): IncomingMail {
  const fromAddress = singleFromAddress(email);
  const text = typeof email.text === "string" && email.text.trim() !== "" ? email.text : textOfHtml(email.html ?? "");
  const excerpt = excerptOf(text);
  const references = parseThreadRefs(email.references);
  return {
    fromAddress,
    envelopeFrom: parseAddress(message.from),
    subject: cleanSubject(email.subject),
    excerpt: excerpt.text,
    excerptTruncated: excerpt.truncated,
    messageId: parseMessageId(email.messageId),
    // RFC 5322 3.6.4: without References, a reply's thread starts from the parent's In-Reply-To.
    threadRefs: references.length > 0 ? references : parseThreadRefs(email.inReplyTo),
    dmarc: dmarcOf(email.headers, fromAddress),
    size,
  };
}

/**
 * The one address in the From field, or null. A message with two From fields, a From naming two mailboxes or a group,
 * or an address that is not plain, has no single sender DMARC could have been judged for, so it is never known.
 */
function singleFromAddress(email: Email): string | null {
  const fields = email.headers.filter((header) => header.key === "from");
  if (fields.length !== 1) return null;
  // Not flattened: a group, even of one member, stays a group here and is refused (RFC 5322 allows none in From).
  const addresses = addressParser(fields[0]?.value ?? "");
  const only = addresses.length === 1 ? addresses[0] : undefined;
  if (only === undefined || only.group !== undefined) return null;
  return parseAddress(only.address);
}
