import type { KnownSendersOutcome, SendMailOutcome } from "./body";
import { secondsUntilNextUtcDay } from "./caps";
import { bodyOf, entryFor, type Handler, type RouteContext } from "./handlers";
import { field, json, notFound, readJsonObject, refuse } from "./http";
import {
  MAIL_STATES,
  MAX_KNOWN_SENDERS,
  MAX_LIST_LIMIT,
  isMailId,
  parseKnownSenders,
  parseSendRequest,
  type MailRecord,
  type MailState,
} from "./mail";

/*
 * The agent's mailbox (plan 4.6, S4), for the API's owner routes and its mail tools. Every route goes to the agent's
 * body, which keeps the mail and decides. Answers use snake_case and are built field by field; times are ms since the
 * epoch. Mail text is the sender's own words: it leaves here as data and the API marks it untrusted.
 */

const DEFAULT_LIST_LIMIT = 50;
/* A send carries up to 10,000 characters of text, which can take up to four bytes each in UTF-8. */
const MAX_SEND_BODY_BYTES = 64 * 1024;

/* Matches a list limit as a query parameter: 1 to 3 decimal digits, no sign, no space. */
const LIMIT_PATTERN = /^\d{1,3}$/;

/** The directory row for a mail route: unknown names are a 404, a half-made agent has no mailbox yet. */
async function mailEntry(context: RouteContext): Promise<{ readonly name: string; readonly off: boolean } | Response> {
  const entry = await entryFor(context);
  if (entry === null) return notFound();
  if (entry.state === "creating") return refuse(409, "not_ready");
  // A row marked off still goes to the body: its mailbox is listed, and a change that needs a live agent is refused.
  return { name: entry.name, off: entry.state === "off" };
}

function mailAnswer(mail: MailRecord): Record<string, unknown> {
  return {
    id: mail.id,
    received_at: mail.receivedAt,
    from: mail.from,
    subject: mail.subject,
    excerpt: mail.excerpt,
    excerpt_truncated: mail.excerptTruncated,
    dmarc: mail.dmarc,
    arrived_as: mail.arrivedAs,
    state: mail.state,
    held_reason: mail.heldReason,
    delivery: mail.delivery,
  };
}

function isMailState(value: unknown): value is MailState {
  return typeof value === "string" && (MAIL_STATES as readonly string[]).includes(value);
}

/** GET .../mail?limit=&state=: newest first. */
export const listMail: Handler = async (context) => {
  const entry = await mailEntry(context);
  if (entry instanceof Response) return entry;
  const query = new URL(context.request.url).searchParams;
  const rawLimit = query.get("limit");
  let limit = DEFAULT_LIST_LIMIT;
  if (rawLimit !== null) {
    limit = LIMIT_PATTERN.test(rawLimit) ? Number(rawLimit) : 0;
    if (limit < 1 || limit > MAX_LIST_LIMIT) return refuse(400, "limit_invalid");
  }
  const rawState = query.get("state");
  if (rawState !== null && !isMailState(rawState)) return refuse(400, "state_invalid");
  const answer = await (await bodyOf(context.env, entry.name)).ownerMail(limit, rawState);
  if (!answer.ok) return refuse(409, "not_ready");
  return json(200, { name: entry.name, address: answer.address, held: answer.held, mail: answer.mail.map(mailAnswer) });
};

/** GET .../mail/:id: one mail, wherever it is in the mailbox. */
export const getMail: Handler = async (context) => {
  const entry = await mailEntry(context);
  if (entry instanceof Response) return entry;
  const id = context.params["id"];
  if (id === undefined || !isMailId(id)) return refuse(400, "mail_id_invalid");
  const outcome = await (await bodyOf(context.env, entry.name)).ownerMailById(id);
  if (outcome.ok) return json(200, { name: entry.name, mail: mailAnswer(outcome.mail) });
  // Not a 404 for a mail it does not hold: the API reads any 404 from the body as "no such agent".
  return refuse(409, outcome.reason === "missing" ? "not_ready" : "mail_not_found");
};

/** POST .../mail/:id/state {"state"}: done, or back to what the mail arrived as. */
export const setMailState: Handler = async (context) => {
  const entry = await mailEntry(context);
  if (entry instanceof Response) return entry;
  const id = context.params["id"];
  if (id === undefined || !isMailId(id)) return refuse(400, "mail_id_invalid");
  const parsed = await readJsonObject(context.request);
  if (!parsed.ok) return parsed.response;
  const state = field(parsed.value, "state");
  if (!isMailState(state)) return refuse(400, "state_invalid");
  const outcome = await (await bodyOf(context.env, entry.name)).setMailState(id, state);
  if (outcome.ok) return json(200, { name: entry.name, mail: mailAnswer(outcome.mail) });
  switch (outcome.reason) {
    case "missing":
      return refuse(409, "not_ready");
    case "mail_not_found":
      // Not a 404: the API reads any 404 from the body as "no such agent".
      return refuse(409, "mail_not_found");
    case "state_invalid":
      return refuse(409, "state_invalid");
  }
};

function sendersAnswer(name: string, outcome: KnownSendersOutcome): Response {
  if (outcome.ok) return json(200, { name, known_senders: outcome.senders, limit: MAX_KNOWN_SENDERS });
  return outcome.reason === "off" ? refuse(410, "off") : refuse(409, "not_ready");
}

/** GET .../mail/known-senders. */
export const getKnownSenders: Handler = async (context) => {
  const entry = await mailEntry(context);
  if (entry instanceof Response) return entry;
  return sendersAnswer(entry.name, await (await bodyOf(context.env, entry.name)).knownSenders());
};

/** PUT .../mail/known-senders {"known_senders": [address, ...]}: replaces the whole list. */
export const putKnownSenders: Handler = async (context) => {
  const entry = await mailEntry(context);
  if (entry instanceof Response) return entry;
  if (entry.off) return refuse(410, "off");
  const parsed = await readJsonObject(context.request);
  if (!parsed.ok) return parsed.response;
  const senders = parseKnownSenders(field(parsed.value, "known_senders"));
  if (senders === null) return refuse(400, "known_senders_invalid");
  return sendersAnswer(entry.name, await (await bodyOf(context.env, entry.name)).setKnownSenders(senders));
};

/** POST .../mail/send {"to","subject","text","in_reply_to"?,"send_id","from"}: one mail the owner approved. */
export const sendMail: Handler = async (context) => {
  const entry = await mailEntry(context);
  if (entry instanceof Response) return entry;
  if (entry.off) return refuse(410, "off");
  const parsed = await readJsonObject(context.request, MAX_SEND_BODY_BYTES);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  // `to` must be one plain address: a list, or a string naming two, is refused before the body is asked.
  const request = parseSendRequest({
    to: field(body, "to"),
    subject: field(body, "subject"),
    text: field(body, "text"),
    inReplyTo: field(body, "in_reply_to"),
    sendId: field(body, "send_id"),
    from: field(body, "from"),
  });
  if (!request.ok) return refuse(400, request.reason);
  const outcome = await (await bodyOf(context.env, entry.name)).sendMail(request.request, context.now);
  return sendAnswer(entry.name, outcome, context.now);
};

function sendAnswer(name: string, outcome: SendMailOutcome, now: number): Response {
  if (outcome.ok) {
    const { from, to, messageId, duplicate, day, used, cap, remaining } = outcome;
    return json(200, { name, sent: true, from, to, message_id: messageId, duplicate, day, used, cap, remaining });
  }
  switch (outcome.reason) {
    case "cap": {
      const { day, used, cap, remaining } = outcome;
      const retryAfter = String(secondsUntilNextUtcDay(now));
      return refuse(429, "cap", { name, kind: "mail_sent", day, used, cap, remaining }, { "Retry-After": retryAfter });
    }
    case "missing":
      return refuse(409, "not_ready");
    case "off":
      return refuse(410, "off");
    case "stopped":
      return refuse(423, "stopped");
    case "level":
      return refuse(403, "level");
    case "not_configured":
      return refuse(503, "mail_not_configured");
    case "from_changed":
    case "in_reply_to_unknown":
      return refuse(409, outcome.reason);
    case "in_progress":
      return refuse(409, "send_in_progress");
    case "send_failed":
      // Definite: the mail service refused it and nothing left. Its own code says why (an E_ code, or "malformed").
      return refuse(409, "send_failed", { code: outcome.code ?? "unknown" });
    case "send_unknown":
      // The call failed in a way that does not say: the mail may have gone, and it stays counted.
      return refuse(503, "send_unknown");
  }
}
