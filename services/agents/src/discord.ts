/**
 * The Discord routes (plan 4.10, stage S10). One Discord application, Playdeck, serves every agent: anyone in a server
 * that added it types `/ask agent:<name> question:<text>`, and the agent's answer edits the deferred response in
 * place. Answers come from the owner's public card only: every Discord asker is a stranger to the agent
 * (services/api/api/channel_events.py). No gateway socket, so ordinary Discord messages are never read.
 *
 *   POST /discord/interactions                   Discord: one interaction, signature checked before anything else
 *   POST /internal/discord/commands              the lead, once: register the /ask command
 *   GET  /internal/agents/:name/discord          API: whether Discord is set up, the command, the install link
 *   POST /internal/agents/:name/discord/deliver  API: answer one question
 *
 * Fail closed throughout: without AGENT_CHANNELS, a usable CHANNEL_TOKEN_KEY, DISCORD_PUBLIC_KEY and
 * DISCORD_APPLICATION_ID every route answers 503 not_configured (the command route needs DISCORD_BOT_TOKEN as well).
 */

import type { ChannelKeys } from "./channels-crypto";
import { channelKeysFor } from "./channels-crypto";
import { CHANNEL_POWER, MAX_DELIVER_UNITS, cleanDisplayName, nonEmpty, type ChannelEnv } from "./channels";
import {
  COULD_NOT_ANSWER,
  NOT_TAKING_QUESTIONS,
  TOO_MANY_QUESTIONS,
  type DiscordAsk,
  type DiscordChannelApi,
  type DiscordDeliverRefusal,
} from "./discord-channel";
import {
  INTERACTION_TOKEN_PATTERN,
  SNOWFLAKE_PATTERN,
  discordPublicKey,
  fetchDiscordApi,
  verifyDiscordRequest,
  type DiscordApi,
  type LinkButton,
} from "./discord-api";
import { findByName } from "./directory";
import type { Env } from "./env";
import { bodyOf, entryFor, type Handler } from "./handlers";
import { field, json, notFound, readJsonObject, refuse } from "./http";
import type { Refusal } from "./levels";
import { logInfo, logWarning } from "./log";
import { isWellFormedName } from "./names";
import { eventText } from "./telegram-text";

/* An interaction with a member, a user and a short question is a few KiB; anything far past it is not Discord's. */
const MAX_INTERACTION_BYTES = 64 * 1024;
/* A delivery's text is at most MAX_DELIVER_UNITS; written as JSON with every character escaped it is under this. */
const MAX_DELIVER_BODY_BYTES = 96 * 1024;

// Interaction and response types (interactions/receiving-and-responding).
const PING = 1;
const APPLICATION_COMMAND = 2;
const PONG = 1;
const CHANNEL_MESSAGE_WITH_SOURCE = 4;
const DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE = 5;
/* Message flag EPHEMERAL (1 << 6): only the asker sees a refusal. */
const EPHEMERAL = 1 << 6;
// Application command types and option types (interactions/application-commands).
const CHAT_INPUT = 1;
const STRING_OPTION = 3;

export const ASK_COMMAND = "ask";
/*
 * The longest question the command takes: the public card's own limit (services/api/api/public_persona.py,
 * MAX_QUESTION), so Discord itself stops a question the agent would refuse as too long.
 */
export const MAX_QUESTION_CHARS = 500;
/* Agent names are 3 to 30 characters (src/names.ts). */
const MIN_NAME_CHARS = 3;
const MAX_NAME_CHARS = 30;
/* A button's label is at most 80 characters (components/reference). */
const MAX_BUTTON_LABEL_CHARS = 80;

/**
 * The one command, as PUT /applications/<id>/commands takes it. Guild installs only (integration type 0), usable in
 * servers (context 0) and in the app's own direct messages (context 1).
 */
export const ASK_COMMAND_DEFINITION = {
  name: ASK_COMMAND,
  type: CHAT_INPUT,
  description: "Ask an agent a question. It answers from what its owner shares publicly.",
  options: [
    {
      type: STRING_OPTION,
      name: "agent",
      description: "The agent's name",
      required: true,
      min_length: MIN_NAME_CHARS,
      max_length: MAX_NAME_CHARS,
    },
    {
      type: STRING_OPTION,
      name: "question",
      description: "Your question",
      required: true,
      min_length: 1,
      max_length: MAX_QUESTION_CHARS,
    },
  ],
  integration_types: [0],
  contexts: [0, 1],
} as const;

/** Where the routes find what they need. Production: the AGENT_CHANNELS namespace and the Worker's settings. */
export interface DiscordRouteDeps {
  channelsFor(env: Env, agent: string): DiscordChannelApi | null;
  keys(env: Env): Promise<ChannelKeys | null>;
  publicKey(env: Env): Promise<CryptoKey | null>;
  applicationId(env: Env): string | undefined;
  botToken(env: Env): string | undefined;
  readonly discord: DiscordApi;
}

export const productionDiscordDeps: DiscordRouteDeps = {
  channelsFor(env, agent) {
    const bindings: ChannelEnv = env;
    return bindings.AGENT_CHANNELS === undefined ? null : bindings.AGENT_CHANNELS.getByName(agent);
  },
  keys: (env) => channelKeysFor(env.CHANNEL_TOKEN_KEY),
  publicKey: (env) => discordPublicKey(nonEmpty(env.DISCORD_PUBLIC_KEY)),
  applicationId(env) {
    const id = nonEmpty(env.DISCORD_APPLICATION_ID);
    return id !== undefined && SNOWFLAKE_PATTERN.test(id) ? id : undefined;
  },
  botToken: (env) => nonEmpty(env.DISCORD_BOT_TOKEN),
  discord: fetchDiscordApi,
};

interface Setup {
  readonly publicKey: CryptoKey;
  readonly applicationId: string;
}

/**
 * The key and the application, or null when either is missing or CHANNEL_TOKEN_KEY is (the route answers 503
 * not_configured). The channels binding is asked for where an agent's object is needed, and a missing one is a 503 too.
 */
async function setupFor(env: Env, deps: DiscordRouteDeps): Promise<Setup | null> {
  const publicKey = await deps.publicKey(env);
  const applicationId = deps.applicationId(env);
  const keys = await deps.keys(env);
  if (publicKey === null || applicationId === undefined || keys === null) return null;
  return { publicKey, applicationId };
}

function notConfigured(): Response {
  return refuse(503, "not_configured");
}

/** The link that adds the application to a server: its commands only, no bot user (oauth2, applications.commands). */
export function installUrl(applicationId: string): string {
  const query = new URLSearchParams({ client_id: applicationId, scope: "applications.commands", integration_type: "0" });
  return `https://discord.com/oauth2/authorize?${query.toString()}`;
}

/** An answer only the asker sees, which pings nobody. */
function ephemeral(content: string): Response {
  return json(200, { type: CHANNEL_MESSAGE_WITH_SOURCE, data: { content, flags: EPHEMERAL, allowed_mentions: { parse: [] } } });
}

/** The one reply for an unknown, half-made, off, stopped or below-verified name, so nobody learns which it was. */
function notTaking(): Response {
  return ephemeral(NOT_TAKING_QUESTIONS);
}

/**
 * The request's raw bytes, at most `max`, or null when it is larger. Read before anything is parsed: the signature
 * covers exactly these bytes.
 */
export async function readRawBody(request: Request, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > max) {
    await request.body?.cancel();
    return null;
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  return bytes.length > max ? null : bytes;
}

/** A JSON object from raw bytes, or null. Called only after the signature was checked. */
export function parseObject(bytes: Uint8Array<ArrayBuffer>): object | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    // Not logged and not passed on: the message quotes the body, which is someone's question.
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
}

// ---- Reading an interaction ----

interface ReadAsk {
  readonly agent: string;
  readonly ask: DiscordAsk;
}

/**
 * The /ask in a verified interaction, or why there is none. The agent's name is lower-cased and trimmed, since people
 * type names as they read them; anything that is still not a well-formed name is treated as unknown.
 */
export function readAsk(interaction: object, applicationId: string): ReadAsk | "not_ask" | "unreadable" {
  if (field(interaction, "application_id") !== applicationId) return "unreadable";
  const data = field(interaction, "data");
  if (typeof data !== "object" || data === null || field(data, "name") !== ASK_COMMAND) return "not_ask";
  const id = field(interaction, "id");
  const token = field(interaction, "token");
  if (typeof id !== "string" || !SNOWFLAKE_PATTERN.test(id)) return "unreadable";
  if (typeof token !== "string" || !INTERACTION_TOKEN_PATTERN.test(token)) return "unreadable";
  // In a server the asker is member.user; in a direct message, user (receiving-and-responding, interaction object).
  const member = field(interaction, "member");
  const user = typeof member === "object" && member !== null ? field(member, "user") : field(interaction, "user");
  if (typeof user !== "object" || user === null) return "unreadable";
  const userId = field(user, "id");
  if (typeof userId !== "string" || !SNOWFLAKE_PATTERN.test(userId) || field(user, "bot") === true) return "unreadable";
  const agent = optionValue(data, "agent");
  const question = optionValue(data, "question");
  if (agent === null || question === null) return "unreadable";
  const text = eventText(question).trim();
  if (text.length === 0) return "unreadable";
  return {
    agent: agent.trim().toLowerCase(),
    ask: { interactionId: id, token, userId, userName: askerName(user, userId), question: text },
  };
}

function optionValue(data: object, name: string): string | null {
  const options = field(data, "options");
  if (!Array.isArray(options)) return null;
  for (const option of options) {
    if (typeof option !== "object" || option === null || field(option, "name") !== name) continue;
    const value = field(option, "value");
    return typeof value === "string" ? value : null;
  }
  return null;
}

/* The asker's display name, then their username, cleaned and cut to 64 characters; their id when neither is left. */
function askerName(user: object, userId: string): string {
  for (const key of ["global_name", "username"]) {
    const value = field(user, key);
    const cleaned = typeof value === "string" ? cleanDisplayName(value) : "";
    if (cleaned.length > 0) return cleaned;
  }
  return userId;
}

// ---- The routes ----

export interface DiscordHandlers {
  readonly discordInteractions: Handler;
  readonly discordCommands: Handler;
  readonly discordStatus: Handler;
  readonly discordDeliver: Handler;
}

export function makeDiscordHandlers(deps: DiscordRouteDeps): DiscordHandlers {
  /**
   * One interaction. The signature is checked on the raw bytes first; a request that fails it gets 401 and nothing
   * else is read. Discord waits 3 seconds for an answer, so the agent's state is read as the body stored it (the API
   * checks the owner's level again before it answers anything), and the question goes to the API from the object's
   * alarm, after the deferred answer is out.
   */
  const discordInteractions: Handler = async (context) => {
    const setup = await setupFor(context.env, deps);
    if (setup === null) {
      await context.request.body?.cancel();
      return notConfigured();
    }
    const raw = await readRawBody(context.request, MAX_INTERACTION_BYTES);
    if (raw === null) return refuse(413, "body_too_large");
    const headers = context.request.headers;
    const verified = await verifyDiscordRequest(
      setup.publicKey,
      headers.get("X-Signature-Ed25519"),
      headers.get("X-Signature-Timestamp"),
      raw,
      context.now,
    );
    if (!verified) return refuse(401, "unauthorized");
    const interaction = parseObject(raw);
    if (interaction === null) return refuse(400, "invalid_json");
    const type = field(interaction, "type");
    if (type === PING) return json(200, { type: PONG });
    if (type !== APPLICATION_COMMAND) return refuse(400, "unsupported");
    const read = readAsk(interaction, setup.applicationId);
    if (read === "not_ask") return notTaking();
    if (read === "unreadable") {
      logWarning("discord_interaction_unreadable", {});
      return notTaking();
    }
    return ask(context.env, read, context.now);
  };

  async function ask(env: Env, read: ReadAsk, now: number): Promise<Response> {
    const { agent, ask: question } = read;
    // Before the name is looked at, so a missing binding answers every name alike.
    const channels = deps.channelsFor(env, agent);
    if (channels === null) return notConfigured();
    if (!isWellFormedName(agent)) return notTaking();
    const entry = await findByName(env.DIRECTORY, agent);
    if (entry === null) return notTaking();
    if (entry.state === "off") return forgetForGood(channels, agent);
    if (entry.state !== "active") return notTaking();
    // The stored state only: a re-check with the API can take longer than Discord waits.
    const verdict = await (await bodyOf(env, agent)).guard(CHANNEL_POWER, { recheck: false });
    if (!verdict.allowed) return verdict.reason === "off" ? forgetForGood(channels, agent) : notTaking();
    const outcome = await channels.discordAccept({ agent, ownerId: entry.userId, ask: question, now });
    if (outcome.accepted) {
      logInfo("discord_question_accepted", { agent });
      return json(200, { type: DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE });
    }
    logInfo("discord_question_dropped", { agent, reason: outcome.reason });
    if (outcome.reason === "too_many" || outcome.reason === "busy") return ephemeral(TOO_MANY_QUESTIONS);
    return outcome.reason === "not_configured" ? ephemeral(COULD_NOT_ANSWER) : notTaking();
  }

  /** Registers /ask for the application, replacing every global command it had (there is only this one). Run once. */
  const discordCommands: Handler = async (context) => {
    const applicationId = deps.applicationId(context.env);
    const botToken = deps.botToken(context.env);
    if (applicationId === undefined || botToken === undefined) return notConfigured();
    const reply = await deps.discord.putGlobalCommands(applicationId, botToken, [ASK_COMMAND_DEFINITION]);
    if (!reply.ok) {
      logWarning("discord_commands_failed", { reason: reply.kind === "refused" ? `status_${reply.status}` : reply.reason });
      if (reply.kind === "refused") return refuse(502, "discord_refused", { status: reply.status });
      return refuse(503, "discord_unavailable");
    }
    logInfo("discord_commands_registered", {});
    return json(200, { registered: true, commands: [`/${ASK_COMMAND}`] });
  };

  /** In every state but half-made: whether Discord is set up here, how people ask, and the link that adds the app. */
  const discordStatus: Handler = async (context) => {
    const entry = await entryFor(context);
    if (entry === null) return notFound();
    if (entry.state === "creating") return refuse(409, "not_ready");
    const setup = await setupFor(context.env, deps);
    if (setup === null || deps.channelsFor(context.env, entry.name) === null) return notConfigured();
    return json(200, {
      name: entry.name,
      available: true,
      command: `/${ASK_COMMAND}`,
      install_url: installUrl(setup.applicationId),
    });
  };

  const discordDeliver: Handler = async (context) => {
    const entry = await entryFor(context);
    if (entry === null) return notFound();
    if (entry.state === "creating") return refuse(409, "not_ready");
    if (entry.state === "off") return refuse(410, "off");
    const channels = (await setupFor(context.env, deps)) === null ? null : deps.channelsFor(context.env, entry.name);
    if (channels === null) return notConfigured();
    const parsed = await readJsonObject(context.request, MAX_DELIVER_BODY_BYTES);
    if (!parsed.ok) return parsed.response;
    const checked = checkDelivery(parsed.value);
    if ("error" in checked) return refuse(400, checked.error);
    const body = await bodyOf(context.env, entry.name);
    let verdict = await body.guard(CHANNEL_POWER, { recheck: false });
    if (!verdict.allowed && verdict.reason === "level") verdict = await body.guard(CHANNEL_POWER);
    if (!verdict.allowed) return guardRefusal(verdict.reason);
    const outcome = await channels.discordDeliver({
      agent: entry.name,
      conversation: checked.conversation,
      text: checked.text,
      button: pageButton(context.env, entry.name),
      now: context.now,
    });
    if (outcome.ok) return json(200, { name: entry.name, sent: true, parts: 1 });
    return deliverRefusal(outcome.reason, outcome.retryAfterMs);
  };

  return { discordInteractions, discordCommands, discordStatus, discordDeliver };
}

/*
 * An agent switched off for good never answers again, and its owner cannot reach its channels any more (the API finds
 * an owner's agent among live ones only). So a question that reaches such an agent forgets every open question it
 * had, and their tokens, before the one reply everyone gets.
 */
async function forgetForGood(channels: DiscordChannelApi, agent: string): Promise<Response> {
  const { forgotten } = await channels.discordForget({ agent });
  if (forgotten > 0) logInfo("discord_questions_removed_off", { agent, count: forgotten });
  return notTaking();
}

/**
 * Forgets the open questions of an agent just switched off for good, for the body's switch-off (src/handlers.ts,
 * after markOff). The number forgotten; 0 when Discord is not set up here. Throws only when the object cannot be
 * reached.
 */
export async function forgetDiscordOfOffAgent(
  env: Env,
  agent: string,
  deps: DiscordRouteDeps = productionDiscordDeps,
): Promise<number> {
  const channels = deps.channelsFor(env, agent);
  if (channels === null) return 0;
  return (await channels.discordForget({ agent })).forgotten;
}

/** A link to the agent's public page under its answer, when the agent domain is set (src/page.ts serves it). */
function pageButton(env: Env, agent: string): LinkButton | null {
  const domain = nonEmpty(env.AGENT_DOMAIN);
  if (domain === undefined) return null;
  const host = `${agent}.${domain.toLowerCase()}`;
  const label = host.length <= MAX_BUTTON_LABEL_CHARS ? host : "Agent page";
  return { label, url: `https://${host}/` };
}

function guardRefusal(reason: Refusal): Response {
  switch (reason) {
    case "missing":
      return refuse(409, "not_ready");
    case "off":
      return refuse(410, "off");
    case "stopped":
      return refuse(423, "stopped");
    case "level":
      return refuse(403, "level");
  }
}

type CheckedDelivery = { readonly conversation: string; readonly text: string } | { readonly error: string };

/** A delivery in the one form the API sends it: the conversation is the interaction's id; reply_to, if any, the same. */
function checkDelivery(body: object): CheckedDelivery {
  const conversation = field(body, "conversation");
  if (typeof conversation !== "string" || !SNOWFLAKE_PATTERN.test(conversation)) return { error: "conversation_invalid" };
  const text = field(body, "text");
  if (typeof text !== "string" || text.trim().length === 0 || text.includes("\u0000")) return { error: "text_invalid" };
  if (text.length > MAX_DELIVER_UNITS) return { error: "text_too_long" };
  const replyTo = field(body, "reply_to") ?? null;
  if (replyTo !== null && (typeof replyTo !== "string" || !SNOWFLAKE_PATTERN.test(replyTo))) return { error: "reply_to_invalid" };
  return { conversation, text };
}

function deliverRefusal(reason: DiscordDeliverRefusal, retryAfterMs: number | null): Response {
  switch (reason) {
    case "not_configured":
      return notConfigured();
    case "conversation_unknown":
      // The question's token is gone: answered already, past its 15 minutes, or never seen.
      return refuse(409, "conversation_unknown");
    case "text_invalid":
      return refuse(400, "text_invalid");
    case "token_unreadable":
      return refuse(503, "token_unreadable");
    case "discord_rate_limited": {
      const waitMs = retryAfterMs ?? 1000;
      const retryAfter = String(Math.max(1, Math.ceil(waitMs / 1000)));
      return refuse(429, reason, { retry_after_ms: waitMs, parts_sent: 0 }, { "Retry-After": retryAfter });
    }
    case "discord_refused":
      return refuse(502, "discord_refused");
    case "discord_unavailable":
      return refuse(503, "discord_unavailable");
  }
}

/** The routes as the Worker serves them (wired in src/routes.ts). */
export const discordHandlers: DiscordHandlers = makeDiscordHandlers(productionDiscordDeps);
