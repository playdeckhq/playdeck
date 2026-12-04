/**
 * The Telegram routes (plan 4.10, stage S6). Each agent gets a real bot of its own through Telegram's Managed Bots
 * (core.telegram.org/bots/features, "Managed Bots"); the bot's webhook comes here, and its messages go to the API as
 * channel events (the channel event contract, services/api/api/channel_events.py). The agent's channels object (src/channels.ts) keeps the bot.
 *
 *   POST   /tg/:name                                  Telegram: one update for the agent's bot
 *   POST   /tg-manager                                Telegram: the manager bot's managed_bot updates
 *   POST   /internal/telegram/manager/webhook         the lead, once: point the manager bot's webhook here
 *   GET    /internal/agents/:name/telegram            API: linked or not, and the bot's username (never its token)
 *   POST   /internal/agents/:name/telegram/link       API: start a link; answers the link the owner opens
 *   DELETE /internal/agents/:name/telegram            API: unlink (deleteWebhook, then forget the token)
 *   POST   /internal/agents/:name/telegram/deliver    API: send the agent's reply into a chat
 *
 * Fail closed throughout: without AGENT_CHANNELS, a usable CHANNEL_TOKEN_KEY and TELEGRAM_MANAGER_BOT_TOKEN every route
 * answers 503 not_configured. Every message text is the sender's, untrusted: it is carried, never read for orders.
 */

import type { ChannelKeys } from "./channels-crypto";
import { channelKeysFor, sameSecret } from "./channels-crypto";
import {
  CHANNEL_POWER,
  MANAGER_OBJECT,
  MAX_DELIVER_UNITS,
  type ChannelApi,
  type ChannelEnv,
  type DeliverRefusal,
  type IncomingMessage,
  type ManagedBotOutcome,
  type ManagerApi,
  type StartLinkOutcome,
  type UnlinkOutcome,
} from "./channels";
import { findByName } from "./directory";
import type { Env } from "./env";
import { bodyOf, entryFor, type Handler, type RouteContext } from "./handlers";
import { field, json, notFound, readJsonObject, refuse } from "./http";
import type { GuardResult, Refusal } from "./levels";
import { logInfo, logWarning } from "./log";
import { isWellFormedName } from "./names";
import { fetchTelegramApi, own, readUser, telegramId, type TelegramApi } from "./telegram-api";
import { eventText, senderName } from "./telegram-text";

/* The header Telegram sends a webhook's secret_token back in (setWebhook). */
export const SECRET_HEADER = "X-Telegram-Bot-Api-Secret-Token";
/* setWebhook takes a secret_token of 1 to 256 characters; a longer header was never ours. */
const MAX_SECRET_CHARS = 256;
/* An update with a 4096-character message and its entities fits easily; anything far past it is not Telegram's. */
const MAX_UPDATE_BYTES = 64 * 1024;
/* A delivery's text is at most MAX_DELIVER_UNITS; written as JSON with every character escaped it is under this. */
const MAX_DELIVER_BODY_BYTES = 96 * 1024;
export const MANAGER_WEBHOOK_PATH = "/tg-manager";
/* The manager bot gets few updates (one per bot made or changed), so a few connections are plenty. */
const MANAGER_MAX_CONNECTIONS = 4;

/*
 * Matches a Telegram user id as the API sends the owner's: a positive whole number with no leading zero, at most 16
 * digits (Telegram ids have at most 52 significant bits).
 */
const OWNER_TELEGRAM_ID_PATTERN = /^[1-9][0-9]{0,15}$/;
/* Matches a Telegram chat id: an optional minus (groups and supergroups), then a whole number with no leading zero. */
const CHAT_ID_PATTERN = /^-?[1-9][0-9]{0,15}$/;
/* Matches a Telegram message id: a positive whole number with no leading zero. */
const MESSAGE_ID_PATTERN = /^[1-9][0-9]{0,15}$/;

/** Where the routes find what they need. Production: the AGENT_CHANNELS namespace and the Worker's secrets. */
export interface TelegramRouteDeps {
  channelsFor(env: Env, agent: string): ChannelApi | null;
  manager(env: Env): ManagerApi | null;
  keys(env: Env): Promise<ChannelKeys | null>;
  managerToken(env: Env): string | undefined;
  readonly telegram: TelegramApi;
}

export const productionTelegramDeps: TelegramRouteDeps = {
  channelsFor(env, agent) {
    const bindings: ChannelEnv = env;
    return bindings.AGENT_CHANNELS === undefined ? null : bindings.AGENT_CHANNELS.getByName(agent);
  },
  manager(env) {
    const bindings: ChannelEnv = env;
    return bindings.AGENT_CHANNELS === undefined ? null : bindings.AGENT_CHANNELS.getByName(MANAGER_OBJECT);
  },
  keys(env) {
    const bindings: ChannelEnv = env;
    return channelKeysFor(bindings.CHANNEL_TOKEN_KEY);
  },
  managerToken(env) {
    const bindings: ChannelEnv = env;
    const token = bindings.TELEGRAM_MANAGER_BOT_TOKEN;
    return token === undefined || token.length === 0 ? undefined : token;
  },
  telegram: fetchTelegramApi,
};

interface Setup {
  readonly keys: ChannelKeys;
  readonly managerToken: string;
  readonly manager: ManagerApi;
  readonly channelsFor: (agent: string) => ChannelApi;
}

/** Everything the Telegram routes need, or null when something is missing (the route answers 503 not_configured). */
async function setupFor(env: Env, deps: TelegramRouteDeps): Promise<Setup | null> {
  const manager = deps.manager(env);
  const managerToken = deps.managerToken(env);
  const keys = await deps.keys(env);
  if (manager === null || managerToken === undefined || keys === null) return null;
  const channelsFor = (agent: string): ChannelApi => {
    const channels = deps.channelsFor(env, agent);
    // The same binding gave the manager, so it gives every agent's object too.
    if (channels === null) throw new Error("AGENT_CHANNELS gave the manager's object but not an agent's");
    return channels;
  };
  return { keys, managerToken, manager, channelsFor };
}

function notConfigured(): Response {
  return refuse(503, "not_configured");
}

/** The body's guard for channels. A stored level that is too low is asked about again: the owner may have proved more. */
async function channelGuard(env: Env, agent: string): Promise<GuardResult> {
  const body = await bodyOf(env, agent);
  const stored = await body.guard(CHANNEL_POWER, { recheck: false });
  if (!stored.allowed && stored.reason === "level") return body.guard(CHANNEL_POWER);
  return stored;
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

/* An empty 200: Telegram takes the update as delivered. Empty, because a JSON answer with a "method" would be run. */
function received(): Response {
  return new Response(null, { status: 200, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}

function dropped(agent: string, reason: string): Response {
  logInfo("telegram_update_dropped", { agent, reason });
  return received();
}

/**
 * Removes the agent's bot: the webhook goes while the token still opens, then the token, its chats and waiting events
 * (ChannelCore.unlink), and the manager's index forgets the bot and any open link.
 */
async function forgetBot(setup: Setup, agent: string): Promise<UnlinkOutcome> {
  const outcome = await setup.channelsFor(agent).unlink({ agent });
  if (outcome.botId !== null) await setup.manager.forgetBot(outcome.botId, agent);
  if (outcome.pendingOwnerTelegramId !== null) await setup.manager.removePending(outcome.pendingOwnerTelegramId, agent);
  return outcome;
}

/*
 * An agent switched off for good never takes a message again, and its owner cannot unlink its bot: the API finds an
 * owner's agent through the directory's live agents only (findLiveByUser). So an update reaching such an agent removes
 * the bot, and no sealed token or webhook is kept for an agent that is gone.
 */
async function droppedForGood(setup: Setup, agent: string): Promise<Response> {
  const outcome = await forgetBot(setup, agent);
  if (outcome.unlinked) logInfo("telegram_bot_removed_off", { agent, webhook_removed: outcome.webhookRemoved });
  return dropped(agent, "off");
}

/**
 * Removes the bot of an agent just switched off for good, for the body's switch-off (src/handlers.ts, after markOff),
 * so the bot goes at once rather than at its next update. True when a bot was removed; false when there was none or
 * the channels are not set up here. Throws only when the channels object cannot be reached.
 */
export async function removeBotOfOffAgent(env: Env, agent: string, deps: TelegramRouteDeps = productionTelegramDeps): Promise<boolean> {
  const setup = await setupFor(env, deps);
  if (setup === null) return false;
  return (await forgetBot(setup, agent)).unlinked;
}

/** The origin a request reached this Worker on, when it is HTTPS (Telegram only calls HTTPS webhooks). */
function httpsOrigin(request: Request): string | null {
  const url = new URL(request.url);
  return url.protocol === "https:" ? url.origin : null;
}

// ---- Reading Telegram's updates ----

/**
 * One text message from an update, or null for anything else: edits, channel posts, media without text, messages sent
 * on behalf of a chat (no person to tell the owner from a stranger), and anything not shaped as Telegram documents it.
 */
export function readUpdate(update: object): IncomingMessage | null {
  const updateId = own(update, "update_id");
  if (typeof updateId !== "number" || !Number.isSafeInteger(updateId) || updateId < 0) return null;
  const message = own(update, "message");
  if (typeof message !== "object" || message === null) return null;
  if (own(message, "sender_chat") !== undefined) return null;
  const text = own(message, "text");
  const chat = own(message, "chat");
  const messageId = own(message, "message_id");
  const from = readUser(own(message, "from"));
  if (typeof text !== "string" || from === null || typeof chat !== "object" || chat === null) return null;
  if (typeof messageId !== "number" || !Number.isSafeInteger(messageId) || messageId <= 0) return null;
  const chatId = telegramId(own(chat, "id"));
  const chatType = own(chat, "type");
  if (chatId === null || (chatType !== "private" && chatType !== "group" && chatType !== "supergroup")) return null;
  // A private chat's id is the other person's own id; anything else is not a private chat Telegram would send.
  if (chatType === "private" && chatId !== from.id) return null;
  const cleaned = eventText(text);
  if (cleaned.trim().length === 0) return null;
  return {
    updateId,
    chatId,
    chatType,
    messageId: String(messageId),
    senderId: from.id,
    senderName: senderName(from),
    senderIsBot: from.isBot,
    text: cleaned,
  };
}

interface ManagedBotUpdate {
  readonly updateId: number;
  readonly botId: string;
  readonly botUsername: string;
  readonly creatorId: string;
}

/** A managed_bot update (ManagedBotUpdated: `user`, who made the bot, and `bot`), or null for anything else. */
export function readManagedBot(update: object): ManagedBotUpdate | null {
  const updateId = own(update, "update_id");
  if (typeof updateId !== "number" || !Number.isSafeInteger(updateId) || updateId < 0) return null;
  const managed = own(update, "managed_bot");
  if (typeof managed !== "object" || managed === null) return null;
  const creator = readUser(own(managed, "user"));
  const bot = readUser(own(managed, "bot"));
  if (creator === null || creator.isBot || bot === null || !bot.isBot || bot.username === null) return null;
  return { updateId, botId: bot.id, botUsername: bot.username, creatorId: creator.id };
}

// ---- The routes ----

export interface TelegramHandlers {
  readonly telegramWebhook: Handler;
  readonly telegramManagerWebhook: Handler;
  readonly telegramManagerSetup: Handler;
  readonly telegramStatus: Handler;
  readonly telegramLink: Handler;
  readonly telegramUnlink: Handler;
  readonly telegramDeliver: Handler;
}

export function makeTelegramHandlers(deps: TelegramRouteDeps): TelegramHandlers {
  /**
   * One update for an agent's bot. The secret is checked first, in constant time, so nobody else learns anything
   * about the agent. After that every answer is 200: an update that may not go further (agent stopped, off, below
   * verified, a repeat, a bot past the depth limit) is dropped, and Telegram does not send it again. For an agent
   * switched off for good the bot is removed as well (droppedForGood).
   */
  const telegramWebhook: Handler = async (context) => {
    const agent = context.params["name"];
    if (agent === undefined || !isWellFormedName(agent)) return notFound();
    const setup = await setupFor(context.env, deps);
    if (setup === null) return notConfigured();
    const entry = await findByName(context.env.DIRECTORY, agent);
    if (entry === null) return notFound();
    const channels = setup.channelsFor(agent);
    const presented = context.request.headers.get(SECRET_HEADER);
    if (presented === null || presented.length === 0 || presented.length > MAX_SECRET_CHARS || !(await channels.checkSecret(presented))) {
      await context.request.body?.cancel();
      return refuse(401, "unauthorized");
    }
    if (entry.state === "off") return droppedForGood(setup, agent);
    if (entry.state !== "active") return dropped(agent, entry.state);
    const verdict = await channelGuard(context.env, agent);
    if (!verdict.allowed) return verdict.reason === "off" ? droppedForGood(setup, agent) : dropped(agent, verdict.reason);
    const parsed = await readJsonObject(context.request, MAX_UPDATE_BYTES);
    if (!parsed.ok) return dropped(agent, "unreadable");
    const message = readUpdate(parsed.value);
    if (message === null) return dropped(agent, "not_text");
    const outcome = await channels.acceptUpdate({ agent, userId: entry.userId, message, now: context.now });
    if (!outcome.accepted) return dropped(agent, outcome.reason);
    logInfo("telegram_update_accepted", { agent, chat: message.chatType, bot_sender: message.senderIsBot });
    return received();
  };

  /**
   * The manager bot's managed_bot updates. A new bot is linked only to the agent whose owner opened a link from the
   * very Telegram account that made the bot, only while that agent is active and its body allows channels. A refusal
   * that can pass (Telegram unreachable, the object busy) is a 503, so Telegram sends the update again.
   */
  const telegramManagerWebhook: Handler = async (context) => {
    const setup = await setupFor(context.env, deps);
    if (setup === null) return notConfigured();
    const presented = context.request.headers.get(SECRET_HEADER) ?? "";
    if (presented.length > MAX_SECRET_CHARS || !(await sameSecret(presented, setup.keys.managerWebhookSecret))) {
      await context.request.body?.cancel();
      return refuse(401, "unauthorized");
    }
    const origin = httpsOrigin(context.request);
    if (origin === null) return notConfigured();
    const parsed = await readJsonObject(context.request, MAX_UPDATE_BYTES);
    if (!parsed.ok) return received();
    const update = readManagedBot(parsed.value);
    if (update === null) return received();
    if (!(await setup.manager.isNewUpdate(update.updateId))) return received();

    const target = await setup.manager.resolveManagedBot({ botId: update.botId, creatorId: update.creatorId, now: context.now });
    if (target === null) {
      logWarning("telegram_managed_bot_unmatched", {});
      await setup.manager.markUpdateSeen(update.updateId);
      return received();
    }
    if (!target.known && !(await mayLink(context, target.agent))) {
      logWarning("telegram_managed_bot_refused", { agent: target.agent });
      await setup.manager.markUpdateSeen(update.updateId);
      return received();
    }
    const outcome = await setup.channelsFor(target.agent).receiveManagedBot({
      agent: target.agent,
      botId: update.botId,
      botUsername: update.botUsername,
      creatorId: update.creatorId,
      webhookOrigin: origin,
      now: context.now,
    });
    return settleManagedBot(setup.manager, update, target.agent, outcome);
  };

  /** Points the manager bot's webhook at this Worker, with the secret derived from CHANNEL_TOKEN_KEY. Run once. */
  const telegramManagerSetup: Handler = async (context) => {
    const setup = await setupFor(context.env, deps);
    if (setup === null) return notConfigured();
    const origin = httpsOrigin(context.request);
    if (origin === null) return refuse(400, "origin_not_https");
    const url = `${origin}${MANAGER_WEBHOOK_PATH}`;
    const reply = await deps.telegram.call(setup.managerToken, "setWebhook", {
      url,
      secret_token: setup.keys.managerWebhookSecret,
      // The manager bot is only ever told of bots made or changed; it has no chats of its own to answer.
      allowed_updates: ["managed_bot"],
      max_connections: MANAGER_MAX_CONNECTIONS,
    });
    if (!reply.ok) {
      logWarning("telegram_manager_webhook_failed", { reason: reply.kind === "refused" ? `status_${reply.status}` : reply.reason });
      return reply.kind === "refused" ? refuse(502, "telegram_refused", { status: reply.status }) : refuse(503, "telegram_unavailable");
    }
    if (reply.result !== true) return refuse(502, "telegram_refused");
    logInfo("telegram_manager_webhook_set", {});
    return json(200, { set: true, url });
  };

  const telegramStatus: Handler = async (context) => {
    const entry = await entryFor(context);
    if (entry === null) return notFound();
    if (entry.state === "creating") return refuse(409, "not_ready");
    const setup = await setupFor(context.env, deps);
    if (setup === null) return notConfigured();
    // In every state, stopped and off included: the owner can always see what is linked, and unlink it.
    const view = await setup.channelsFor(entry.name).view();
    return json(200, {
      name: entry.name,
      linked: view.linked,
      bot_id: view.botId,
      bot_username: view.botUsername,
      linked_at: view.linkedAt,
      pending_expires_at: view.pendingExpiresAt,
    });
  };

  const telegramLink: Handler = async (context) => {
    const entry = await entryFor(context);
    if (entry === null) return notFound();
    if (entry.state === "creating") return refuse(409, "not_ready");
    if (entry.state === "off") return refuse(410, "off");
    const setup = await setupFor(context.env, deps);
    if (setup === null) return notConfigured();
    const parsed = await readJsonObject(context.request);
    if (!parsed.ok) return parsed.response;
    const owner = field(parsed.value, "owner_telegram_id");
    if (typeof owner !== "string" || !OWNER_TELEGRAM_ID_PATTERN.test(owner)) return refuse(400, "owner_telegram_id_invalid");
    const verdict = await channelGuard(context.env, entry.name);
    if (!verdict.allowed) return guardRefusal(verdict.reason);
    const outcome = await setup.channelsFor(entry.name).startLink({ agent: entry.name, ownerTelegramId: owner, now: context.now });
    if (!outcome.ok) return linkRefusal(outcome.reason);
    if (outcome.replacedOwnerTelegramId !== null) await setup.manager.removePending(outcome.replacedOwnerTelegramId, entry.name);
    await setup.manager.addPending({ ownerTelegramId: owner, agent: entry.name, expiresAt: outcome.expiresAt });
    return json(200, {
      name: entry.name,
      link: outcome.link,
      suggested_username: outcome.suggestedUsername,
      expires_at: outcome.expiresAt,
    });
  };

  /** Unlink works in every state: it only ever takes power away. */
  const telegramUnlink: Handler = async (context) => {
    const entry = await entryFor(context);
    if (entry === null) return notFound();
    if (entry.state === "creating") return refuse(409, "not_ready");
    const setup = await setupFor(context.env, deps);
    if (setup === null) return notConfigured();
    const outcome = await forgetBot(setup, entry.name);
    return json(200, {
      name: entry.name,
      unlinked: outcome.unlinked,
      bot_username: outcome.botUsername,
      webhook_removed: outcome.webhookRemoved,
    });
  };

  const telegramDeliver: Handler = async (context) => {
    const entry = await entryFor(context);
    if (entry === null) return notFound();
    if (entry.state === "creating") return refuse(409, "not_ready");
    if (entry.state === "off") return refuse(410, "off");
    const setup = await setupFor(context.env, deps);
    if (setup === null) return notConfigured();
    const parsed = await readJsonObject(context.request, MAX_DELIVER_BODY_BYTES);
    if (!parsed.ok) return parsed.response;
    const checked = checkDelivery(parsed.value);
    if ("error" in checked) return refuse(400, checked.error);
    const verdict = await channelGuard(context.env, entry.name);
    if (!verdict.allowed) return guardRefusal(verdict.reason);
    const outcome = await setup.channelsFor(entry.name).deliver({ agent: entry.name, ...checked, now: context.now });
    if (outcome.ok) return json(200, { name: entry.name, sent: true, parts: outcome.parts, message_ids: outcome.messageIds });
    return deliverRefusal(outcome.reason, outcome.partsSent, outcome.retryAfterMs);
  };

  return {
    telegramWebhook,
    telegramManagerWebhook,
    telegramManagerSetup,
    telegramStatus,
    telegramLink,
    telegramUnlink,
    telegramDeliver,
  };
}

/** A new bot goes only to an agent that is active and whose body allows channels right now. */
async function mayLink(context: RouteContext, agent: string): Promise<boolean> {
  const entry = await findByName(context.env.DIRECTORY, agent);
  if (entry === null || entry.state !== "active") return false;
  return (await channelGuard(context.env, agent)).allowed;
}

/* The refusals after which Telegram should send the managed_bot update again: they can pass on their own. */
const MANAGED_BOT_RETRY: ReadonlySet<string> = new Set(["busy", "not_configured", "telegram_unavailable"]);

async function settleManagedBot(
  manager: ManagerApi,
  update: ManagedBotUpdate,
  agent: string,
  outcome: ManagedBotOutcome,
): Promise<Response> {
  if (!outcome.ok) {
    if (MANAGED_BOT_RETRY.has(outcome.reason)) return refuse(503, outcome.reason);
    logWarning("telegram_managed_bot_ignored", { agent, reason: outcome.reason });
  } else if (outcome.outcome === "owner_changed") {
    await manager.forgetBot(update.botId, agent);
  } else {
    await manager.recordLinked({ botId: update.botId, agent, ownerTelegramId: update.creatorId });
  }
  await manager.markUpdateSeen(update.updateId);
  return received();
}

function linkRefusal(reason: Extract<StartLinkOutcome, { ok: false }>["reason"]): Response {
  switch (reason) {
    case "already_linked":
      return refuse(409, "already_linked");
    case "not_configured":
      return notConfigured();
    case "manager_unavailable":
    case "manager_not_ready":
      return refuse(503, reason);
  }
}

type CheckedDelivery = { readonly conversation: string; readonly text: string; readonly replyTo: string | null } | { readonly error: string };

/** A delivery's body in the one form the API sends it (the channel event contract, services/api/api/channel_events.py). */
function checkDelivery(body: object): CheckedDelivery {
  const conversation = field(body, "conversation");
  if (typeof conversation !== "string" || !CHAT_ID_PATTERN.test(conversation) || !Number.isSafeInteger(Number(conversation))) {
    return { error: "conversation_invalid" };
  }
  const text = field(body, "text");
  if (typeof text !== "string" || text.trim().length === 0 || text.includes("\u0000")) return { error: "text_invalid" };
  if (text.length > MAX_DELIVER_UNITS) return { error: "text_too_long" };
  const replyTo = field(body, "reply_to") ?? null;
  if (replyTo !== null && (typeof replyTo !== "string" || !MESSAGE_ID_PATTERN.test(replyTo))) return { error: "reply_to_invalid" };
  return { conversation, text, replyTo };
}

function deliverRefusal(reason: DeliverRefusal, partsSent: number, retryAfterMs: number | null): Response {
  switch (reason) {
    case "not_configured":
      return notConfigured();
    case "not_linked":
      return refuse(409, "not_linked");
    case "conversation_unknown":
      return refuse(403, "conversation_unknown");
    case "text_invalid":
    case "text_too_long":
      return refuse(400, reason);
    case "token_unreadable":
      return refuse(503, "token_unreadable");
    case "rate_limited":
    case "telegram_rate_limited": {
      const waitMs = retryAfterMs ?? 0;
      return refuse(429, reason, { retry_after_ms: waitMs, parts_sent: partsSent }, { "Retry-After": String(Math.max(1, Math.ceil(waitMs / 1000))) });
    }
    case "telegram_refused":
      return refuse(502, "telegram_refused", { parts_sent: partsSent });
    case "telegram_unavailable":
      return refuse(503, "telegram_unavailable", { parts_sent: partsSent });
  }
}

/** The routes as the Worker serves them (wired in src/routes.ts). */
export const telegramHandlers: TelegramHandlers = makeTelegramHandlers(productionTelegramDeps);
