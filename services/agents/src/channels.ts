/**
 * The agent's channels (plan 4.10, stages S6 and S10): `AgentChannels`, one Durable Object per agent keyed by the
 * agent's name, keeps that agent's own Telegram bot, its open Discord questions (src/discord-channel.ts) and its Slack
 * install (src/slack-channel.ts). Two more objects of the same class keep indexes: MANAGER_OBJECT, which agent each
 * new Telegram bot was made for, and SLACK_INDEX_OBJECT, which agent each Slack workspace belongs to.
 *
 * How a bot comes to be (core.telegram.org/bots/features, "Managed Bots"; Bot API 9.6): the owner opens
 * `https://t.me/newbot/<manager>/<suggested username>?name=<name>` and confirms in Telegram; the manager bot then gets a
 * `managed_bot` update naming the creator and the new bot, and fetches the new bot's token with getManagedBotToken.
 * Only the owner's own Telegram account (the one linked to the shared bot) can complete a link: the update's creator
 * must be the account the owner started the link from.
 *
 * What is kept, per agent: the bot's id and username, its token sealed with AES-GCM (src/channels-crypto.ts), only the
 * SHA-256 of the webhook's secret_token, the update ids seen lately, how deep each chat's bot-to-bot exchange is, the
 * chats the bot heard from, and the events waiting to reach the API. The token never leaves this object except to
 * Telegram, and nothing here logs it.
 *
 * Every message is handed to the API as a channel event (the contract in services/api/api/channel_events.py) from this
 * object's alarm, so a webhook answers Telegram, Discord or Slack at once and an API that is waking or deploying is
 * tried again.
 */

import { getAgentByName } from "agents";
import { DurableObject } from "cloudflare:workers";
import type { AgentBody } from "./body";
import {
  channelKeysFor,
  openToken,
  randomSecret,
  readSealedToken,
  sealToken,
  secretDigest,
  secretMatches,
  tokenContext,
  type ChannelKeys,
  type SealedToken,
} from "./channels-crypto";
import type { Env } from "./env";
import { DEFAULT_TIMEOUT_MS, type ApiBinding } from "./level-source";
import type { Power } from "./levels";
import { logInfo, logWarning } from "./log";
import { deliveryOf, type Delivery } from "./schedules";
import {
  DISCORD_LIMITS_KEY,
  DISCORD_OUTBOX_PREFIX,
  DISCORD_OUTBOX_SEQ_KEY,
  DISCORD_PER_AGENT_PER_MINUTE,
  DISCORD_PER_USER_PER_MINUTE,
  DiscordCore,
  type DiscordAcceptInput,
  type DiscordAcceptOutcome,
  type DiscordChannelApi,
  type DiscordDeliverInput,
  type DiscordDeliverOutcome,
} from "./discord-channel";
import { fetchDiscordApi } from "./discord-api";
import {
  SLACK_LIMITS_KEY,
  SLACK_OUTBOX_PREFIX,
  SLACK_OUTBOX_SEQ_KEY,
  SLACK_PER_AGENT_PER_MINUTE,
  SLACK_PER_USER_PER_MINUTE,
  SlackCore,
  SlackIndex,
  type SlackAcceptInput,
  type SlackAcceptOutcome,
  type SlackChannelApi,
  type SlackClaim,
  type SlackDeliverInput,
  type SlackDeliverOutcome,
  type SlackForgetInput,
  type SlackIndexApi,
  type SlackInstallInput,
  type SlackStartLinkInput,
  type SlackStartLinkOutcome,
  type SlackTakeStateInput,
  type SlackTakeStateOutcome,
  type SlackUnlinkOutcome,
  type SlackView,
} from "./slack-channel";
import { fetchSlackApi } from "./slack-api";
import { BOT_TOKEN_PATTERN, fetchTelegramApi, own, type TelegramApi, type TelegramReply } from "./telegram-api";
import { randomCode, senderName, splitForTelegram, suggestedUsername } from "./telegram-text";

/* Channels are a level 1 power: a verified owner's agent may have Telegram, Discord and Slack (plan 2.2, 4.10). */
export const CHANNEL_POWER: Power = "channel_in";

/*
 * The key of the one AgentChannels object that keeps the manager bot's index. "~" is never in an agent's name
 * (src/names.ts), so no agent's own object can ever be this one.
 */
export const MANAGER_OBJECT = "~telegram-manager";
/* The key of the one AgentChannels object that maps each Slack workspace to its agent. "~" is never in a name. */
export const SLACK_INDEX_OBJECT = "~slack-index";

/** The bindings the channels need beside the body's (src/env.ts). Optional: a missing one answers 503 not_configured. */
export interface ChannelEnv {
  readonly AGENT_BODY: Env["AGENT_BODY"];
  readonly API: Env["API"];
  readonly API_KEY?: string;
  /** One AgentChannels object per agent, keyed by the agent's name, plus MANAGER_OBJECT and SLACK_INDEX_OBJECT. */
  readonly AGENT_CHANNELS?: DurableObjectNamespace<AgentChannels>;
  /** Seals bot tokens and derives the manager webhook's secret (src/channels-crypto.ts). At least 32 characters. */
  readonly CHANNEL_TOKEN_KEY?: string;
  /** The manager bot's own token, from BotFather, with Bot Management Mode on. */
  readonly TELEGRAM_MANAGER_BOT_TOKEN?: string;
  /** The Discord application's id: open questions are answered through its interaction webhooks. */
  readonly DISCORD_APPLICATION_ID?: string;
}

// ---- Limits ----

/* The owner has this long to confirm the new bot in Telegram after opening the link. */
export const LINK_TTL_MS = 30 * 60_000;
/*
 * Telegram numbers updates in sequence but may start again at random after a quiet week (Update, update_id), so
 * repeats are found by remembering ids, not by a high-water mark. A redelivery comes soon after the first, so the
 * last 200 are plenty.
 */
export const SEEN_UPDATES_KEPT = 200;
/*
 * Telegram asks bots that talk to bots to end every exchange: drop repeats, reply at most every few seconds, and
 * enforce a maximum depth (core.telegram.org/bots/features, "Bot-to-Bot Communication"). Here a chat may carry at most
 * MAX_BOT_DEPTH bot messages in a row; a person writing in it starts it again, and so do 10 quiet minutes.
 */
export const MAX_BOT_DEPTH = 3;
export const BOT_DEPTH_RESET_MS = 10 * 60_000;
const DEPTH_CHATS_KEPT = 200;
/*
 * One message every 3 seconds per agent bot, across all its chats: "one reply every few seconds per bot" (Bot-to-Bot
 * Communication), and at most 20 a minute, which is also the most a bot may send to one group
 * (core.telegram.org/bots/faq, "My bot is hitting limits").
 */
export const SEND_GAP_MS = 3_000;
/* A delivery waits at most this long for its turn to send; past it the API is told 429 and when to come back. */
export const MAX_SEND_WAIT_MS = 10_000;
/* A reply is at most this many messages. The API cuts its replies to fit (agent/channel_client.py). */
export const MAX_PARTS = 4;
/* The longest text a delivery takes, in UTF-16 units: three full Telegram messages. */
export const MAX_DELIVER_UNITS = 3 * 4096;
/*
 * A reply goes only to a chat that wrote to the agent's bot within this time, so the API's key alone can never make
 * the bot write to anyone else (a bot cannot open a chat by itself anyway).
 */
export const CHAT_KEPT_MS = 30 * 86_400_000;
const CHATS_KEPT = 500;
/* Messages handed to the API per agent bot per minute. Past it they are dropped, so a flood cannot run up turns. */
export const INBOUND_PER_MINUTE = 30;
/* Events waiting for the API. Past it new messages are dropped until the API catches up. */
export const OUTBOX_MAX = 50;
/*
 * A delivery to the API that fails in a way that can pass (no answer, 5xx, 429, 403) is tried again 30 s and then
 * 2 minutes later: a deploy of the API answers 503 for about a minute (as for schedule events, README "One retry").
 */
export const OUTBOX_RETRY_DELAYS_MS: readonly number[] = [30_000, 120_000];
/* Telegram keeps at most this many connections open to one bot's webhook (setWebhook, max_connections, 1-100). */
const WEBHOOK_MAX_CONNECTIONS = 4;

// ---- Storage ----

/** What the channels keep across evictions: the Durable Object's key-value storage, or a map in the tests. */
export interface ChannelStore {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  /** Up to `limit` entries whose keys start with `prefix`, in key order. */
  list(prefix: string, limit: number): Promise<ReadonlyMap<string, unknown>>;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
}

function durableStore(storage: DurableObjectStorage): ChannelStore {
  return {
    get: (key) => storage.get(key),
    put: (key, value) => storage.put(key, value),
    delete: (key) => storage.delete(key),
    list: (prefix, limit) => storage.list({ prefix, limit }),
    getAlarm: () => storage.getAlarm(),
    setAlarm: (at) => storage.setAlarm(at),
  };
}

const BOT_KEY = "telegram:bot";
const PENDING_KEY = "telegram:pending";
const SEEN_KEY = "telegram:seen";
const DEPTH_KEY = "telegram:depth";
const CHATS_KEY = "telegram:chats";
const INBOUND_KEY = "telegram:inbound";
const OUTBOX_PREFIX = "outbox:";
const OUTBOX_SEQ_KEY = "outbox-seq";
const PER_AGENT_KEYS = [BOT_KEY, PENDING_KEY, SEEN_KEY, DEPTH_KEY, CHATS_KEY, INBOUND_KEY] as const;

const MANAGER_PENDING_PREFIX = "manager:pending:";
const MANAGER_BOT_PREFIX = "manager:bot:";
const MANAGER_SEEN_KEY = "manager:seen";

interface StoredBot {
  readonly botId: string;
  readonly username: string;
  /** The Telegram account that made the bot: the owner's own, as linked to the shared bot. */
  readonly ownerTelegramId: string;
  readonly token: SealedToken;
  readonly secretDigest: string;
  readonly linkedAt: number;
}

interface StoredPending {
  readonly ownerTelegramId: string;
  readonly username: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

// ---- What the routes and the API exchange with an agent's channels (also the RPC surface) ----

export const CHANNEL_NAMES = ["telegram", "discord", "slack"] as const;
export type ChannelName = (typeof CHANNEL_NAMES)[number];

/** An event for the API's channel event route (the channel event contract, services/api/api/channel_events.py). The contract is fixed; do not add fields. */
export interface ChannelEvent {
  readonly user_id: string;
  readonly name: string;
  readonly channel: ChannelName;
  readonly conversation: string;
  readonly message_id: string;
  readonly sender_id: string;
  readonly sender_name: string;
  readonly sender_is_bot: boolean;
  readonly text: string;
}

export interface TelegramView {
  readonly linked: boolean;
  readonly botId: string | null;
  readonly botUsername: string | null;
  readonly linkedAt: number | null;
  /** When a link the owner started stops working, while one is open. */
  readonly pendingExpiresAt: number | null;
}

export interface StartLinkInput {
  readonly agent: string;
  /** The owner's own Telegram account, as the API has it linked to the shared bot. Only it can complete the link. */
  readonly ownerTelegramId: string;
  readonly now: number;
}

export type StartLinkOutcome =
  | {
      readonly ok: true;
      readonly link: string;
      readonly suggestedUsername: string;
      readonly expiresAt: number;
      /** The account of an earlier open link this one replaced, so the manager's index forgets it. */
      readonly replacedOwnerTelegramId: string | null;
    }
  | { readonly ok: false; readonly reason: "not_configured" | "already_linked" | "manager_unavailable" | "manager_not_ready" };

export interface ManagedBotInput {
  readonly agent: string;
  readonly botId: string;
  readonly botUsername: string;
  readonly creatorId: string;
  /** https://<this Worker's host>, as the manager's webhook was reached. The bot's webhook goes to the same host. */
  readonly webhookOrigin: string;
  readonly now: number;
}

export type ManagedBotOutcome =
  | { readonly ok: true; readonly outcome: "linked" | "token_updated" | "unchanged" | "owner_changed" }
  | {
      readonly ok: false;
      /** busy, not_configured and telegram_unavailable can pass: the manager answers 503 and Telegram sends it again. */
      readonly reason: "no_pending" | "other_bot" | "token_invalid" | "busy" | "not_configured" | "telegram_unavailable";
    };

/** One text message from a Telegram update, as the webhook read it (src/telegram.ts, readUpdate). */
export interface IncomingMessage {
  readonly updateId: number;
  readonly chatId: string;
  readonly chatType: "private" | "group" | "supergroup";
  readonly messageId: string;
  readonly senderId: string;
  readonly senderName: string;
  readonly senderIsBot: boolean;
  readonly text: string;
}

export interface AcceptInput {
  readonly agent: string;
  readonly userId: string;
  readonly message: IncomingMessage;
  readonly now: number;
}

export type AcceptOutcome =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly reason: "not_linked" | "duplicate" | "bot_depth" | "too_many" | "outbox_full" };

export interface DeliverInput {
  readonly agent: string;
  readonly conversation: string;
  readonly text: string;
  readonly replyTo: string | null;
  readonly now: number;
}

export type DeliverRefusal =
  | "not_configured"
  | "not_linked"
  | "conversation_unknown"
  | "text_invalid"
  | "text_too_long"
  | "token_unreadable"
  | "rate_limited"
  | "telegram_rate_limited"
  | "telegram_refused"
  | "telegram_unavailable";

export type DeliverOutcome =
  | { readonly ok: true; readonly parts: number; readonly messageIds: readonly number[] }
  | { readonly ok: false; readonly reason: DeliverRefusal; readonly partsSent: number; readonly retryAfterMs: number | null };

export interface UnlinkOutcome {
  readonly unlinked: boolean;
  readonly botId: string | null;
  readonly botUsername: string | null;
  readonly ownerTelegramId: string | null;
  readonly pendingOwnerTelegramId: string | null;
  readonly webhookRemoved: boolean;
}

/** One agent's channels, as the routes call them. AgentChannels over RPC in production; ChannelCore in the tests. */
export interface ChannelApi {
  view(): Promise<TelegramView>;
  checkSecret(presented: string): Promise<boolean>;
  startLink(input: StartLinkInput): Promise<StartLinkOutcome>;
  receiveManagedBot(input: ManagedBotInput): Promise<ManagedBotOutcome>;
  acceptUpdate(input: AcceptInput): Promise<AcceptOutcome>;
  deliver(input: DeliverInput): Promise<DeliverOutcome>;
  unlink(input: { readonly agent: string }): Promise<UnlinkOutcome>;
}

export interface ManagedTarget {
  readonly agent: string;
  /** True when the bot is already one an agent has; false for a new bot matched to an open link. */
  readonly known: boolean;
}

/** The manager bot's index, as the routes call it. */
export interface ManagerApi {
  isNewUpdate(updateId: number): Promise<boolean>;
  markUpdateSeen(updateId: number): Promise<void>;
  addPending(input: { readonly ownerTelegramId: string; readonly agent: string; readonly expiresAt: number }): Promise<void>;
  removePending(ownerTelegramId: string, agent: string): Promise<void>;
  resolveManagedBot(input: { readonly botId: string; readonly creatorId: string; readonly now: number }): Promise<ManagedTarget | null>;
  recordLinked(input: { readonly botId: string; readonly agent: string; readonly ownerTelegramId: string }): Promise<void>;
  forgetBot(botId: string, agent: string): Promise<void>;
}

// ---- Events to the API ----

/** Where channel events go. Replaceable so tests stand in for the API. */
export interface ChannelEvents {
  send(event: ChannelEvent): Promise<Delivery>;
}

/*
 * The channel event route's URL. A service binding sends every request to the bound Worker whatever the host says, so
 * the host names nothing on the internet (the same origin as src/level-source.ts and src/schedules.ts use).
 */
const CHANNEL_EVENTS_URL = "https://api.internal/internal/agents/channel-events";

/**
 * Posts one event over the API's service binding with the body's own API key, as schedule events go
 * (src/schedules.ts): no redirect followed, at most DEFAULT_TIMEOUT_MS. Never throws. The API answers at once (202, or
 * 200 for a repeat); the agent's turn runs after that, so nothing here waits for it.
 */
export class HttpChannelEvents implements ChannelEvents {
  readonly #api: ApiBinding;
  readonly #apiKey: string | undefined;

  constructor(options: { readonly api: ApiBinding; readonly apiKey: string | undefined }) {
    this.#api = options.api;
    this.#apiKey = options.apiKey;
  }

  async send(event: ChannelEvent): Promise<Delivery> {
    if (this.#apiKey === undefined || this.#apiKey.length === 0) {
      return { ok: false, refused: false, retryable: false, reason: "no_api_key" };
    }
    let response: Response;
    try {
      response = await this.#api.fetch(CHANNEL_EVENTS_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.#apiKey}`, Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify(event),
        // A redirect would carry the key to wherever it points; the contract has none, so any 3xx is a failure.
        redirect: "manual",
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      return { ok: false, refused: false, retryable: true, reason: timedOut ? "timeout" : "network", cause: error };
    }
    await response.body?.cancel();
    // 202 taken, 200 a repeat it had taken; 403, 429 and 5xx can pass; 400 and 401 will not.
    return deliveryOf(response.status);
  }
}

// ---- The queue of events waiting for the API, one per channel in each agent's object ----

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** What a channel's intake needs from its outbox. Discord and Slack get theirs from AgentChannels. */
export interface EventQueue {
  isFull(): Promise<boolean>;
  /**
   * Counts one message from `senderId` against the per-minute limits, or says it is past them (and counts nothing).
   * Always true for an outbox with no limits.
   */
  admit(senderId: string, now: number): Promise<boolean>;
  enqueue(event: ChannelEvent, now: number): Promise<void>;
  /** Forgets every waiting event and the limits' counts. */
  clear(): Promise<void>;
}

/** Messages handed to the API per minute: for the whole agent on this channel, and for one sender. */
export interface IntakeLimits {
  /** Where the counts are kept. Must not start with the outbox's prefix. */
  readonly key: string;
  readonly perMinute: number;
  readonly perSenderPerMinute: number;
}

/* Why an event never reached the API: the body's guard refused it, or the API did not take it and the tries ran out. */
export type DropReason = "guard" | "undelivered";

export interface EventOutboxDeps {
  readonly store: ChannelStore;
  readonly channel: ChannelName;
  /** Its events' storage keys start with this. Each channel has its own, so one channel's unlink never empties another's. */
  readonly prefix: string;
  readonly seqKey: string;
  readonly events: ChannelEvents;
  readonly mayReceive: (agent: string) => Promise<boolean>;
  readonly clock: Clock;
  /** Told of every event dropped for good, so a sender kept waiting (a deferred Discord answer) hears why. */
  readonly onDropped?: (event: ChannelEvent, reason: DropReason) => Promise<void>;
  readonly limits?: IntakeLimits;
}

/* Senders whose counts are kept per channel and agent; the oldest go first, and a minute later they count for nothing. */
const SENDERS_KEPT = 500;

/**
 * The events one channel of one agent has waiting for the API. Handed on from the object's alarm, so a webhook answers
 * its channel at once and an API that is waking or deploying is tried again.
 */
export class EventOutbox implements EventQueue {
  constructor(private readonly deps: EventOutboxDeps) {}

  async isFull(): Promise<boolean> {
    return (await this.deps.store.list(this.deps.prefix, OUTBOX_MAX)).size >= OUTBOX_MAX;
  }

  async admit(senderId: string, now: number): Promise<boolean> {
    const limits = this.deps.limits;
    if (limits === undefined) return true;
    const stored = await this.deps.store.get(limits.key);
    const all = readWindow(isObject(stored) ? own(stored, "all") : undefined, now);
    const senders = readSenderWindows(isObject(stored) ? own(stored, "senders") : undefined, now);
    const sender = senders.get(senderId) ?? { start: now, count: 0 };
    if (all.count >= limits.perMinute || sender.count >= limits.perSenderPerMinute) return false;
    senders.delete(senderId);
    senders.set(senderId, { start: sender.start, count: sender.count + 1 });
    const counts = { all: { start: all.start, count: all.count + 1 }, senders: [...senders].slice(-SENDERS_KEPT) };
    await this.deps.store.put(limits.key, counts);
    return true;
  }

  async enqueue(event: ChannelEvent, now: number): Promise<void> {
    const { store } = this.deps;
    const seq = readCount(await store.get(this.deps.seqKey)) + 1;
    await store.put(this.deps.seqKey, seq);
    const item: OutboxItem = { event, attempts: 0, nextAt: now };
    await store.put(`${this.deps.prefix}${String(seq).padStart(12, "0")}`, item);
    const alarm = await store.getAlarm();
    if (alarm === null || alarm > now) await store.setAlarm(now);
  }

  async clear(): Promise<void> {
    for (const key of (await this.deps.store.list(this.deps.prefix, OUTBOX_MAX)).keys()) await this.deps.store.delete(key);
    if (this.deps.limits !== undefined) await this.deps.store.delete(this.deps.limits.key);
  }

  /**
   * Hands every waiting event that is due to the API. Returns when to run again, or null when nothing waits. Called by
   * the object's alarm; the body's guard is asked again first, so a Stop now or an off that came after the message
   * arrived still stops it.
   *
   * Each event is read again from storage before it is sent and before a retry is written back. Sending is a call out
   * of this object, and while it waits other calls run here: an unlink or a new link then forgets every waiting event
   * (clear), and an event it forgot must neither be sent nor written back. Outbox keys come from a counter that is
   * never reset, so a key that is still there is still the same event.
   */
  async drain(): Promise<number | null> {
    const { store } = this.deps;
    const now = this.deps.clock.now();
    let next: number | null = null;
    for (const key of (await store.list(this.deps.prefix, OUTBOX_MAX)).keys()) {
      const value = await store.get(key);
      if (value === undefined) continue;
      const item = readOutboxItem(value, this.deps.channel);
      if (item === null) {
        await store.delete(key);
        logWarning("channel_event_unreadable", { channel: this.deps.channel });
        continue;
      }
      if (item.nextAt > now) {
        next = next === null ? item.nextAt : Math.min(next, item.nextAt);
        continue;
      }
      const retryAt = await this.#deliverEvent(item, now);
      if ((await store.get(key)) === undefined) continue;
      if (retryAt === null) {
        await store.delete(key);
        continue;
      }
      await store.put(key, { event: item.event, attempts: item.attempts + 1, nextAt: retryAt });
      next = next === null ? retryAt : Math.min(next, retryAt);
    }
    return next;
  }

  /** One event to the API. Null when it is done with (taken, or given up on); otherwise when to try again. */
  async #deliverEvent(item: OutboxItem, now: number): Promise<number | null> {
    const agent = item.event.name;
    const channel = this.deps.channel;
    if (!(await this.deps.mayReceive(agent))) {
      logInfo("channel_event_dropped", { agent, channel, reason: "guard" });
      await this.#dropped(item.event, "guard");
      return null;
    }
    const delivery = await this.deps.events.send(item.event);
    if (delivery.ok) return null;
    const delay = OUTBOX_RETRY_DELAYS_MS[item.attempts];
    if (delivery.retryable && delay !== undefined) {
      logWarning("channel_event_retrying", { agent, channel, reason: delivery.reason, attempt: item.attempts + 1 });
      return now + delay;
    }
    logWarning("channel_event_dropped", { agent, channel, reason: delivery.reason });
    await this.#dropped(item.event, "undelivered");
    return null;
  }

  async #dropped(event: ChannelEvent, reason: DropReason): Promise<void> {
    if (this.deps.onDropped === undefined) return;
    try {
      await this.deps.onDropped(event, reason);
    } catch (error) {
      // Telling the sender is a courtesy: the event is dropped either way, and the events after it must still go.
      logWarning("channel_event_drop_notice_failed", {
        agent: event.name,
        channel: event.channel,
        reason: error instanceof Error ? error.name : "unknown",
      });
    }
  }
}

// ---- One agent's Telegram bot ----

export interface ChannelCoreDeps {
  readonly store: ChannelStore;
  readonly telegram: TelegramApi;
  readonly events: ChannelEvents;
  readonly keys: () => Promise<ChannelKeys | null>;
  readonly managerToken: () => string | undefined;
  /** Whether the agent's body lets a message through now, by its stored state (off, stopped, level). */
  readonly mayReceive: (agent: string) => Promise<boolean>;
  readonly clock: Clock;
}

export class ChannelCore implements ChannelApi {
  /* When the bot may send its next message. Memory only: an object that was evicted had been quiet for a while. */
  #nextSendAt = 0;
  /* One managed_bot update at a time, so two deliveries of it never set two webhook secrets. */
  #linking = false;
  readonly #outbox: EventOutbox;

  constructor(private readonly deps: ChannelCoreDeps) {
    this.#outbox = new EventOutbox({
      store: deps.store,
      channel: "telegram",
      prefix: OUTBOX_PREFIX,
      seqKey: OUTBOX_SEQ_KEY,
      events: deps.events,
      mayReceive: deps.mayReceive,
      clock: deps.clock,
    });
  }

  async view(): Promise<TelegramView> {
    const bot = readBot(await this.deps.store.get(BOT_KEY));
    const pending = readPending(await this.deps.store.get(PENDING_KEY));
    const open = pending !== null && pending.expiresAt > this.deps.clock.now() ? pending : null;
    return {
      linked: bot !== null,
      botId: bot?.botId ?? null,
      botUsername: bot?.username ?? null,
      linkedAt: bot?.linkedAt ?? null,
      pendingExpiresAt: bot === null ? (open?.expiresAt ?? null) : null,
    };
  }

  async checkSecret(presented: string): Promise<boolean> {
    const bot = readBot(await this.deps.store.get(BOT_KEY));
    return bot !== null && (await secretMatches(presented, bot.secretDigest));
  }

  async startLink(input: StartLinkInput): Promise<StartLinkOutcome> {
    const managerToken = this.deps.managerToken();
    if ((await this.deps.keys()) === null || managerToken === undefined) return { ok: false, reason: "not_configured" };
    if (readBot(await this.deps.store.get(BOT_KEY)) !== null) return { ok: false, reason: "already_linked" };
    const me = await this.deps.telegram.call(managerToken, "getMe", {});
    if (!me.ok) {
      logWarning("telegram_manager_unavailable", { agent: input.agent, reason: replyReason(me) });
      return { ok: false, reason: "manager_unavailable" };
    }
    const manager = readManager(me.result);
    if (manager === null) {
      // Bot Management Mode is off for the manager bot in BotFather, or getMe answered something else.
      logWarning("telegram_manager_not_ready", { agent: input.agent });
      return { ok: false, reason: "manager_not_ready" };
    }
    const previous = readPending(await this.deps.store.get(PENDING_KEY));
    const username = suggestedUsername(input.agent, randomCode());
    const expiresAt = input.now + LINK_TTL_MS;
    const pending: StoredPending = { ownerTelegramId: input.ownerTelegramId, username, createdAt: input.now, expiresAt };
    await this.deps.store.put(PENDING_KEY, pending);
    logInfo("telegram_link_started", { agent: input.agent });
    return {
      ok: true,
      link: `https://t.me/newbot/${manager}/${username}?name=${encodeURIComponent(input.agent)}`,
      suggestedUsername: username,
      expiresAt,
      replacedOwnerTelegramId: previous !== null && previous.ownerTelegramId !== input.ownerTelegramId ? previous.ownerTelegramId : null,
    };
  }

  async receiveManagedBot(input: ManagedBotInput): Promise<ManagedBotOutcome> {
    if (this.#linking) return { ok: false, reason: "busy" };
    this.#linking = true;
    try {
      return await this.#receiveManagedBot(input);
    } finally {
      this.#linking = false;
    }
  }

  async #receiveManagedBot(input: ManagedBotInput): Promise<ManagedBotOutcome> {
    const keys = await this.deps.keys();
    const managerToken = this.deps.managerToken();
    if (keys === null || managerToken === undefined) return { ok: false, reason: "not_configured" };
    const bot = readBot(await this.deps.store.get(BOT_KEY));
    if (bot !== null) return this.#updateKnownBot(bot, input, keys, managerToken);
    if (!(await this.#pendingFor(input))) return { ok: false, reason: "no_pending" };

    const token = await this.#managedToken(managerToken, input.botId);
    if (!token.ok) return { ok: false, reason: token.reason };
    const secret = randomSecret();
    if (!(await this.#setWebhook(token.token, input, secret))) return { ok: false, reason: "telegram_unavailable" };
    // Read again after the calls to Telegram: an unlink that landed meanwhile wins, and the new webhook goes.
    if (!(await this.#pendingFor(input))) {
      await this.#deleteWebhook(input.agent, token.token);
      return { ok: false, reason: "no_pending" };
    }
    const stored: StoredBot = {
      botId: input.botId,
      username: input.botUsername,
      ownerTelegramId: input.creatorId,
      token: await sealToken(keys.tokenKey, token.token, tokenContext(input.agent, input.botId)),
      secretDigest: await secretDigest(secret),
      linkedAt: input.now,
    };
    await this.#forgetChats();
    await this.deps.store.put(BOT_KEY, stored);
    await this.deps.store.delete(PENDING_KEY);
    logInfo("telegram_linked", { agent: input.agent });
    return { ok: true, outcome: "linked" };
  }

  /** The managed_bot update for a bot this agent has: its token changed, or its owner did. */
  async #updateKnownBot(bot: StoredBot, input: ManagedBotInput, keys: ChannelKeys, managerToken: string): Promise<ManagedBotOutcome> {
    if (bot.botId !== input.botId) return { ok: false, reason: "other_bot" };
    if (bot.ownerTelegramId !== input.creatorId) {
      // Someone else holds the bot now; it no longer speaks for this agent.
      await this.#forget(input.agent, bot, keys);
      logWarning("telegram_owner_changed", { agent: input.agent });
      return { ok: true, outcome: "owner_changed" };
    }
    const token = await this.#managedToken(managerToken, bot.botId);
    if (!token.ok) return { ok: false, reason: token.reason };
    const current = await openToken(keys.tokenKey, bot.token, tokenContext(input.agent, bot.botId));
    if (current.ok && current.token === token.token) return { ok: true, outcome: "unchanged" };
    const secret = randomSecret();
    if (!(await this.#setWebhook(token.token, input, secret))) return { ok: false, reason: "telegram_unavailable" };
    const updated: StoredBot = {
      ...bot,
      token: await sealToken(keys.tokenKey, token.token, tokenContext(input.agent, bot.botId)),
      secretDigest: await secretDigest(secret),
    };
    await this.deps.store.put(BOT_KEY, updated);
    logInfo("telegram_token_replaced", { agent: input.agent });
    return { ok: true, outcome: "token_updated" };
  }

  async #pendingFor(input: ManagedBotInput): Promise<boolean> {
    const pending = readPending(await this.deps.store.get(PENDING_KEY));
    return pending !== null && pending.expiresAt > input.now && pending.ownerTelegramId === input.creatorId;
  }

  async #managedToken(
    managerToken: string,
    botId: string,
  ): Promise<{ readonly ok: true; readonly token: string } | { readonly ok: false; readonly reason: "telegram_unavailable" | "token_invalid" }> {
    const reply = await this.deps.telegram.call(managerToken, "getManagedBotToken", { user_id: Number(botId) });
    if (!reply.ok) {
      logWarning("telegram_managed_token_failed", { reason: replyReason(reply) });
      return { ok: false, reason: "telegram_unavailable" };
    }
    const token = reply.result;
    if (typeof token !== "string" || !BOT_TOKEN_PATTERN.test(token) || !token.startsWith(`${botId}:`)) {
      return { ok: false, reason: "token_invalid" };
    }
    return { ok: true, token };
  }

  async #setWebhook(token: string, input: ManagedBotInput, secret: string): Promise<boolean> {
    const reply = await this.deps.telegram.call(token, "setWebhook", {
      url: `${input.webhookOrigin}/tg/${input.agent}`,
      secret_token: secret,
      // Text messages only: no edits, reactions, members or channel posts reach the agent.
      allowed_updates: ["message"],
      // Whatever reached the bot before it was this agent's is not for the agent.
      drop_pending_updates: true,
      max_connections: WEBHOOK_MAX_CONNECTIONS,
    });
    if (reply.ok && reply.result === true) return true;
    logWarning("telegram_set_webhook_failed", { agent: input.agent, reason: reply.ok ? "not_true" : replyReason(reply) });
    return false;
  }

  async #deleteWebhook(agent: string, token: string): Promise<boolean> {
    const reply = await this.deps.telegram.call(token, "deleteWebhook", { drop_pending_updates: true });
    if (reply.ok && reply.result === true) return true;
    logWarning("telegram_delete_webhook_failed", { agent, reason: reply.ok ? "not_true" : replyReason(reply) });
    return false;
  }

  async acceptUpdate(input: AcceptInput): Promise<AcceptOutcome> {
    const { message, now } = input;
    const store = this.deps.store;
    if (readBot(await store.get(BOT_KEY)) === null) return { accepted: false, reason: "not_linked" };
    const seen = readNumbers(await store.get(SEEN_KEY));
    if (seen.includes(message.updateId)) return { accepted: false, reason: "duplicate" };
    // Remembered before anything can drop it, so Telegram's repeat of a dropped update is dropped as a repeat.
    await store.put(SEEN_KEY, [...seen, message.updateId].slice(-SEEN_UPDATES_KEPT));
    if (!(await this.#passesDepth(message, now))) return { accepted: false, reason: "bot_depth" };
    const window = readWindow(await store.get(INBOUND_KEY), now);
    if (window.count >= INBOUND_PER_MINUTE) return { accepted: false, reason: "too_many" };
    if (await this.#outbox.isFull()) return { accepted: false, reason: "outbox_full" };
    await store.put(INBOUND_KEY, { start: window.start, count: window.count + 1 });
    await this.#rememberChat(message.chatId, now);
    await this.#outbox.enqueue(eventFor(input), now);
    return { accepted: true };
  }

  /** The depth rule for bot senders (MAX_BOT_DEPTH). A person's message clears the chat's count. */
  async #passesDepth(message: IncomingMessage, now: number): Promise<boolean> {
    const depths = readDepths(await this.deps.store.get(DEPTH_KEY));
    const current = depths.get(message.chatId);
    if (!message.senderIsBot) {
      if (current !== undefined && depths.delete(message.chatId)) await this.deps.store.put(DEPTH_KEY, [...depths]);
      return true;
    }
    const depth = current !== undefined && now - current.at <= BOT_DEPTH_RESET_MS ? current.depth : 0;
    const passes = depth < MAX_BOT_DEPTH;
    // A dropped message still moves the time on, so a bot that keeps sending stays held until it is quiet.
    depths.delete(message.chatId);
    depths.set(message.chatId, { depth: passes ? depth + 1 : depth, at: now });
    await this.deps.store.put(DEPTH_KEY, [...depths].slice(-DEPTH_CHATS_KEPT));
    return passes;
  }

  async #rememberChat(chatId: string, now: number): Promise<void> {
    const chats = readChats(await this.deps.store.get(CHATS_KEY));
    chats.delete(chatId);
    chats.set(chatId, now);
    const kept = [...chats].filter(([, at]) => now - at <= CHAT_KEPT_MS).slice(-CHATS_KEPT);
    await this.deps.store.put(CHATS_KEY, kept);
  }

  /** Hands every waiting Telegram event that is due to the API (EventOutbox.drain). */
  drainOutbox(): Promise<number | null> {
    return this.#outbox.drain();
  }

  async deliver(input: DeliverInput): Promise<DeliverOutcome> {
    const keys = await this.deps.keys();
    if (keys === null) return refusedDelivery("not_configured");
    const bot = readBot(await this.deps.store.get(BOT_KEY));
    if (bot === null) return refusedDelivery("not_linked");
    const heardAt = readChats(await this.deps.store.get(CHATS_KEY)).get(input.conversation);
    if (heardAt === undefined || input.now - heardAt > CHAT_KEPT_MS) return refusedDelivery("conversation_unknown");
    const parts = splitForTelegram(input.text);
    if (parts.length === 0) return refusedDelivery("text_invalid");
    if (parts.length > MAX_PARTS) return refusedDelivery("text_too_long");
    const opened = await openToken(keys.tokenKey, bot.token, tokenContext(input.agent, bot.botId));
    if (!opened.ok) {
      logWarning("telegram_token_unreadable", { agent: input.agent });
      return refusedDelivery("token_unreadable");
    }
    const clock = this.deps.clock;
    const start = Math.max(clock.now(), this.#nextSendAt);
    const wait = start - clock.now();
    if (wait > MAX_SEND_WAIT_MS) return { ok: false, reason: "rate_limited", partsSent: 0, retryAfterMs: wait };
    // Every part's turn is taken before the first wait, so a delivery that arrives meanwhile queues behind all of them.
    this.#nextSendAt = start + parts.length * SEND_GAP_MS;
    const messageIds: number[] = [];
    for (const [index, part] of parts.entries()) {
      const delay = start + index * SEND_GAP_MS - clock.now();
      if (delay > 0) await clock.sleep(delay);
      const reply = await this.deps.telegram.call(opened.token, "sendMessage", sendParams(input, part, index));
      if (!reply.ok) return sendFailure(input.agent, reply, index);
      const sent = reply.result;
      const sentId = typeof sent === "object" && sent !== null ? own(sent, "message_id") : undefined;
      if (typeof sentId === "number") messageIds.push(sentId);
    }
    return { ok: true, parts: parts.length, messageIds };
  }

  async unlink(input: { readonly agent: string }): Promise<UnlinkOutcome> {
    const keys = await this.deps.keys();
    const bot = readBot(await this.deps.store.get(BOT_KEY));
    const pending = readPending(await this.deps.store.get(PENDING_KEY));
    const webhookRemoved = bot !== null ? await this.#forget(input.agent, bot, keys) : false;
    if (bot === null) await this.#forgetChats();
    await this.deps.store.delete(PENDING_KEY);
    if (bot !== null || pending !== null) logInfo("telegram_unlinked", { agent: input.agent, webhook_removed: webhookRemoved });
    return {
      unlinked: bot !== null,
      botId: bot?.botId ?? null,
      botUsername: bot?.username ?? null,
      ownerTelegramId: bot?.ownerTelegramId ?? null,
      pendingOwnerTelegramId: pending?.ownerTelegramId ?? null,
      webhookRemoved,
    };
  }

  /**
   * Stops the bot reaching this agent and forgets everything about it. The webhook is removed first while the token
   * still opens; the token is forgotten whether or not Telegram could be reached, and a webhook left behind then
   * fails the secret check, since its digest is gone too.
   */
  async #forget(agent: string, bot: StoredBot, keys: ChannelKeys | null): Promise<boolean> {
    const opened = keys === null ? null : await openToken(keys.tokenKey, bot.token, tokenContext(agent, bot.botId));
    const removed = opened !== null && opened.ok ? await this.#deleteWebhook(agent, opened.token) : false;
    await this.deps.store.delete(BOT_KEY);
    await this.#forgetChats();
    return removed;
  }

  /** Everything learned from a bot's chats, and every event still waiting from them. */
  async #forgetChats(): Promise<void> {
    for (const key of PER_AGENT_KEYS) {
      if (key !== BOT_KEY && key !== PENDING_KEY) await this.deps.store.delete(key);
    }
    await this.#outbox.clear();
  }
}

function sendParams(input: DeliverInput, part: string, index: number): Record<string, unknown> {
  const params: Record<string, unknown> = {
    chat_id: Number(input.conversation),
    text: part,
    // A link in a reply is not opened on the agent's behalf to draw a preview.
    link_preview_options: { is_disabled: true },
  };
  if (index === 0 && input.replyTo !== null) {
    params["reply_parameters"] = { message_id: Number(input.replyTo), allow_sending_without_reply: true };
  }
  return params;
}

function refusedDelivery(reason: DeliverRefusal): DeliverOutcome {
  return { ok: false, reason, partsSent: 0, retryAfterMs: null };
}

function sendFailure(agent: string, reply: Exclude<TelegramReply, { ok: true }>, partsSent: number): DeliverOutcome {
  logWarning("telegram_send_failed", { agent, reason: replyReason(reply), parts_sent: partsSent });
  if (reply.kind === "unavailable") return { ok: false, reason: "telegram_unavailable", partsSent, retryAfterMs: null };
  if (reply.status === 429) {
    const retryAfterMs = (reply.retryAfter ?? Math.ceil(SEND_GAP_MS / 1000)) * 1000;
    return { ok: false, reason: "telegram_rate_limited", partsSent, retryAfterMs };
  }
  return { ok: false, reason: "telegram_refused", partsSent, retryAfterMs: null };
}

/** A short reason for a log line: the status or the failure's kind, never Telegram's words, which can quote a chat. */
function replyReason(reply: Exclude<TelegramReply, { ok: true }>): string {
  return reply.kind === "refused" ? `status_${reply.status}` : reply.reason;
}

function eventFor(input: AcceptInput): ChannelEvent {
  const { message } = input;
  return {
    user_id: input.userId,
    name: input.agent,
    channel: "telegram",
    conversation: message.chatId,
    message_id: message.messageId,
    sender_id: message.senderId,
    sender_name: message.senderName,
    sender_is_bot: message.senderIsBot,
    text: message.text,
  };
}

/*
 * Matches a Telegram bot username as getMe gives it: a letter, then letters, digits and "_", 5 to 32 characters in all
 * (the length the link form t.me/newbot/<manager>/... takes).
 */
const BOT_USERNAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;

/** The manager bot's username from getMe, or null when it cannot manage bots (Bot Management Mode is off). */
function readManager(result: unknown): string | null {
  if (typeof result !== "object" || result === null) return null;
  const username = own(result, "username");
  if (own(result, "can_manage_bots") !== true || typeof username !== "string" || !BOT_USERNAME_PATTERN.test(username)) return null;
  return username;
}

// ---- The manager bot's index ----

interface IndexedPending {
  readonly agent: string;
  readonly expiresAt: number;
}

/**
 * Which agent a managed_bot update is for. A new bot is matched by its creator: the owner's own Telegram account, as
 * given when the owner started the link, so nobody else can make a bot that speaks for the agent. A bot already
 * linked is matched by its id.
 */
export class ManagerIndex implements ManagerApi {
  constructor(private readonly store: ChannelStore) {}

  async isNewUpdate(updateId: number): Promise<boolean> {
    return !readNumbers(await this.store.get(MANAGER_SEEN_KEY)).includes(updateId);
  }

  async markUpdateSeen(updateId: number): Promise<void> {
    const seen = readNumbers(await this.store.get(MANAGER_SEEN_KEY));
    if (!seen.includes(updateId)) await this.store.put(MANAGER_SEEN_KEY, [...seen, updateId].slice(-SEEN_UPDATES_KEPT));
  }

  async addPending(input: { readonly ownerTelegramId: string; readonly agent: string; readonly expiresAt: number }): Promise<void> {
    const pending: IndexedPending = { agent: input.agent, expiresAt: input.expiresAt };
    await this.store.put(`${MANAGER_PENDING_PREFIX}${input.ownerTelegramId}`, pending);
  }

  async removePending(ownerTelegramId: string, agent: string): Promise<void> {
    const key = `${MANAGER_PENDING_PREFIX}${ownerTelegramId}`;
    if (readIndexedPending(await this.store.get(key))?.agent === agent) await this.store.delete(key);
  }

  async resolveManagedBot(input: { readonly botId: string; readonly creatorId: string; readonly now: number }): Promise<ManagedTarget | null> {
    const known = await this.store.get(`${MANAGER_BOT_PREFIX}${input.botId}`);
    if (typeof known === "string") return { agent: known, known: true };
    const key = `${MANAGER_PENDING_PREFIX}${input.creatorId}`;
    const pending = readIndexedPending(await this.store.get(key));
    if (pending === null) return null;
    if (pending.expiresAt <= input.now) {
      await this.store.delete(key);
      return null;
    }
    return { agent: pending.agent, known: false };
  }

  async recordLinked(input: { readonly botId: string; readonly agent: string; readonly ownerTelegramId: string }): Promise<void> {
    await this.store.put(`${MANAGER_BOT_PREFIX}${input.botId}`, input.agent);
    await this.removePending(input.ownerTelegramId, input.agent);
  }

  async forgetBot(botId: string, agent: string): Promise<void> {
    const key = `${MANAGER_BOT_PREFIX}${botId}`;
    if ((await this.store.get(key)) === agent) await this.store.delete(key);
  }
}

/**
 * One run of an AgentChannels alarm: each step (a channel's drain, the Discord token prune) in turn, then the alarm
 * for the soonest moment any of them is due again.
 *
 * An alarm set while the steps ran is never pushed back. The steps wait on calls out of the object (the API, the
 * agent's body), and meanwhile a new message can be taken; its outbox sets the alarm to now, and a drain that listed
 * its keys before it arrived does not send it. While the handler runs, getAlarm() answers null until something sets
 * an alarm (Durable Object Storage API, getAlarm), so whatever it answers here was set during this run.
 */
export async function runChannelAlarm(store: ChannelStore, steps: readonly (() => Promise<number | null>)[]): Promise<void> {
  let next: number | null = null;
  for (const step of steps) {
    const at = await step();
    if (at !== null && (next === null || at < next)) next = at;
  }
  if (next === null) return;
  const current = await store.getAlarm();
  if (current === null || current > next) await store.setAlarm(next);
}

// ---- The Durable Object ----

/**
 * One agent's channels, keyed by the agent's name (and the two indexes, keyed MANAGER_OBJECT and SLACK_INDEX_OBJECT).
 * Reached only from the channel routes (src/telegram.ts, src/discord.ts, src/slack.ts), over RPC. It decides nothing
 * about levels: the routes ask the agent's body first, and the alarm asks it again before each event goes to the API.
 */
export class AgentChannels
  extends DurableObject<ChannelEnv>
  implements ChannelApi, ManagerApi, DiscordChannelApi, SlackChannelApi, SlackIndexApi
{
  readonly core: ChannelCore;
  readonly index: ManagerIndex;
  readonly discord: DiscordCore;
  readonly slack: SlackCore;
  readonly slackIndex: SlackIndex;
  readonly #store: ChannelStore;
  readonly #outboxes: readonly EventOutbox[];

  constructor(ctx: DurableObjectState, env: ChannelEnv) {
    super(ctx, env);
    const store = durableStore(ctx.storage);
    this.#store = store;
    const events = new HttpChannelEvents({ api: env.API, apiKey: env.API_KEY });
    const keys = (): Promise<ChannelKeys | null> => channelKeysFor(env.CHANNEL_TOKEN_KEY);
    const mayReceive = async (agent: string): Promise<boolean> => {
      const body = await getAgentByName<Env, AgentBody>(env.AGENT_BODY, agent);
      return (await body.guard(CHANNEL_POWER, { recheck: false })).allowed;
    };
    const clock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };
    this.core = new ChannelCore({
      store,
      telegram: fetchTelegramApi,
      events,
      keys,
      managerToken: () => (env.TELEGRAM_MANAGER_BOT_TOKEN === "" ? undefined : env.TELEGRAM_MANAGER_BOT_TOKEN),
      mayReceive,
      clock,
    });
    this.index = new ManagerIndex(store);

    const discordOutbox = new EventOutbox({
      store,
      channel: "discord",
      prefix: DISCORD_OUTBOX_PREFIX,
      seqKey: DISCORD_OUTBOX_SEQ_KEY,
      events,
      mayReceive,
      clock,
      limits: { key: DISCORD_LIMITS_KEY, perMinute: DISCORD_PER_AGENT_PER_MINUTE, perSenderPerMinute: DISCORD_PER_USER_PER_MINUTE },
      onDropped: (event, reason) => this.discord.tellDropped(event, reason, Date.now()),
    });
    this.discord = new DiscordCore({
      store,
      discord: fetchDiscordApi,
      outbox: discordOutbox,
      keys,
      applicationId: () => nonEmpty(env.DISCORD_APPLICATION_ID),
    });
    const slackOutbox = new EventOutbox({
      store,
      channel: "slack",
      prefix: SLACK_OUTBOX_PREFIX,
      seqKey: SLACK_OUTBOX_SEQ_KEY,
      events,
      mayReceive,
      clock,
      limits: { key: SLACK_LIMITS_KEY, perMinute: SLACK_PER_AGENT_PER_MINUTE, perSenderPerMinute: SLACK_PER_USER_PER_MINUTE },
    });
    this.slack = new SlackCore({ store, slack: fetchSlackApi, outbox: slackOutbox, keys, clock });
    this.slackIndex = new SlackIndex(store);
    this.#outboxes = [discordOutbox, slackOutbox];
  }

  /** Hands every channel's waiting events to the API, forgets Discord tokens that ran out, and comes back when due. */
  override async alarm(): Promise<void> {
    await runChannelAlarm(this.#store, [
      () => this.core.drainOutbox(),
      () => this.discord.prune(Date.now()),
      ...this.#outboxes.map((outbox) => () => outbox.drain()),
    ]);
  }

  view(): Promise<TelegramView> {
    return this.core.view();
  }

  checkSecret(presented: string): Promise<boolean> {
    return this.core.checkSecret(presented);
  }

  startLink(input: StartLinkInput): Promise<StartLinkOutcome> {
    return this.core.startLink(input);
  }

  receiveManagedBot(input: ManagedBotInput): Promise<ManagedBotOutcome> {
    return this.core.receiveManagedBot(input);
  }

  acceptUpdate(input: AcceptInput): Promise<AcceptOutcome> {
    return this.core.acceptUpdate(input);
  }

  deliver(input: DeliverInput): Promise<DeliverOutcome> {
    return this.core.deliver(input);
  }

  unlink(input: { readonly agent: string }): Promise<UnlinkOutcome> {
    return this.core.unlink(input);
  }

  isNewUpdate(updateId: number): Promise<boolean> {
    return this.index.isNewUpdate(updateId);
  }

  markUpdateSeen(updateId: number): Promise<void> {
    return this.index.markUpdateSeen(updateId);
  }

  addPending(input: { readonly ownerTelegramId: string; readonly agent: string; readonly expiresAt: number }): Promise<void> {
    return this.index.addPending(input);
  }

  removePending(ownerTelegramId: string, agent: string): Promise<void> {
    return this.index.removePending(ownerTelegramId, agent);
  }

  resolveManagedBot(input: { readonly botId: string; readonly creatorId: string; readonly now: number }): Promise<ManagedTarget | null> {
    return this.index.resolveManagedBot(input);
  }

  recordLinked(input: { readonly botId: string; readonly agent: string; readonly ownerTelegramId: string }): Promise<void> {
    return this.index.recordLinked(input);
  }

  forgetBot(botId: string, agent: string): Promise<void> {
    return this.index.forgetBot(botId, agent);
  }

  discordAccept(input: DiscordAcceptInput): Promise<DiscordAcceptOutcome> {
    return this.discord.discordAccept(input);
  }

  discordDeliver(input: DiscordDeliverInput): Promise<DiscordDeliverOutcome> {
    return this.discord.discordDeliver(input);
  }

  discordForget(input: { readonly agent: string }): Promise<{ readonly forgotten: number }> {
    return this.discord.discordForget(input);
  }

  slackView(now: number): Promise<SlackView> {
    return this.slack.slackView(now);
  }

  slackStartLink(input: SlackStartLinkInput): Promise<SlackStartLinkOutcome> {
    return this.slack.slackStartLink(input);
  }

  slackTakeState(input: SlackTakeStateInput): Promise<SlackTakeStateOutcome> {
    return this.slack.slackTakeState(input);
  }

  slackSaveInstall(input: SlackInstallInput): Promise<{ readonly ok: boolean; readonly replacedTeamId: string | null }> {
    return this.slack.slackSaveInstall(input);
  }

  slackAccept(input: SlackAcceptInput): Promise<SlackAcceptOutcome> {
    return this.slack.slackAccept(input);
  }

  slackDeliver(input: SlackDeliverInput): Promise<SlackDeliverOutcome> {
    return this.slack.slackDeliver(input);
  }

  slackUnlink(input: { readonly agent: string }): Promise<SlackUnlinkOutcome> {
    return this.slack.slackUnlink(input);
  }

  slackForget(input: SlackForgetInput): Promise<{ readonly forgotten: boolean }> {
    return this.slack.slackForget(input);
  }

  slackTeamAgent(teamId: string): Promise<string | null> {
    return this.slackIndex.slackTeamAgent(teamId);
  }

  slackClaimTeam(input: { readonly teamId: string; readonly agent: string; readonly takeFrom: string | null }): Promise<SlackClaim> {
    return this.slackIndex.slackClaimTeam(input);
  }

  slackReleaseTeam(input: { readonly teamId: string; readonly agent: string }): Promise<void> {
    return this.slackIndex.slackReleaseTeam(input);
  }
}

/** A setting's value, or undefined when it is unset or empty (wrangler.jsonc writes an unfilled var as ""). */
export function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value.trim().length === 0 ? undefined : value.trim();
}

/** A display name for a channel event: invisible characters out, at most 64 code points, by Telegram's own rule. */
export function cleanDisplayName(name: string): string {
  return senderName({ id: "0", isBot: false, firstName: name, lastName: null, username: null });
}

// ---- Reading what storage holds: every value is checked, so a bad row is treated as absent, never trusted ----

interface OutboxItem {
  readonly event: ChannelEvent;
  readonly attempts: number;
  readonly nextAt: number;
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: object, key: string): string | null {
  const found = own(value, key);
  return typeof found === "string" ? found : null;
}

function num(value: object, key: string): number | null {
  const found = own(value, key);
  return typeof found === "number" && Number.isFinite(found) ? found : null;
}

function readBot(value: unknown): StoredBot | null {
  if (!isObject(value)) return null;
  const botId = str(value, "botId");
  const username = str(value, "username");
  const ownerTelegramId = str(value, "ownerTelegramId");
  const token = readSealedToken(own(value, "token"));
  const digest = str(value, "secretDigest");
  const linkedAt = num(value, "linkedAt");
  if (botId === null || username === null || ownerTelegramId === null || token === null || digest === null || linkedAt === null) {
    return null;
  }
  return { botId, username, ownerTelegramId, token, secretDigest: digest, linkedAt };
}

function readPending(value: unknown): StoredPending | null {
  if (!isObject(value)) return null;
  const ownerTelegramId = str(value, "ownerTelegramId");
  const username = str(value, "username");
  const createdAt = num(value, "createdAt");
  const expiresAt = num(value, "expiresAt");
  if (ownerTelegramId === null || username === null || createdAt === null || expiresAt === null) return null;
  return { ownerTelegramId, username, createdAt, expiresAt };
}

function readIndexedPending(value: unknown): IndexedPending | null {
  if (!isObject(value)) return null;
  const agent = str(value, "agent");
  const expiresAt = num(value, "expiresAt");
  return agent === null || expiresAt === null ? null : { agent, expiresAt };
}

function readNumbers(value: unknown): number[] {
  return Array.isArray(value) ? value.filter((item): item is number => typeof item === "number") : [];
}

function readCount(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function readWindow(value: unknown, now: number): { readonly start: number; readonly count: number } {
  const start = isObject(value) ? num(value, "start") : null;
  const count = isObject(value) ? num(value, "count") : null;
  if (start === null || count === null || now - start >= 60_000 || now < start) return { start: now, count: 0 };
  return { start, count };
}

/** Each sender's one-minute window, oldest first; a window that has run out is dropped. */
function readSenderWindows(value: unknown, now: number): Map<string, { readonly start: number; readonly count: number }> {
  const windows = new Map<string, { readonly start: number; readonly count: number }>();
  if (!Array.isArray(value)) return windows;
  for (const entry of value) {
    if (!Array.isArray(entry)) continue;
    const [sender, state] = entry;
    if (typeof sender !== "string") continue;
    const window = readWindow(state, now);
    if (window.count > 0) windows.set(sender, window);
  }
  return windows;
}

function readDepths(value: unknown): Map<string, { readonly depth: number; readonly at: number }> {
  const depths = new Map<string, { readonly depth: number; readonly at: number }>();
  if (!Array.isArray(value)) return depths;
  for (const entry of value) {
    if (!Array.isArray(entry)) continue;
    const [chat, state] = entry;
    if (typeof chat !== "string" || !isObject(state)) continue;
    const depth = num(state, "depth");
    const at = num(state, "at");
    if (depth !== null && at !== null) depths.set(chat, { depth, at });
  }
  return depths;
}

function readChats(value: unknown): Map<string, number> {
  const chats = new Map<string, number>();
  if (!Array.isArray(value)) return chats;
  for (const entry of value) {
    if (!Array.isArray(entry)) continue;
    const [chat, at] = entry;
    if (typeof chat === "string" && typeof at === "number") chats.set(chat, at);
  }
  return chats;
}

function readEvent(value: unknown, channel: ChannelName): ChannelEvent | null {
  if (!isObject(value) || own(value, "channel") !== channel) return null;
  const userId = str(value, "user_id");
  const name = str(value, "name");
  const conversation = str(value, "conversation");
  const messageId = str(value, "message_id");
  const senderId = str(value, "sender_id");
  const senderName = str(value, "sender_name");
  const text = str(value, "text");
  const isBot = own(value, "sender_is_bot");
  if (userId === null || name === null || conversation === null || messageId === null || senderId === null) return null;
  if (senderName === null || text === null || typeof isBot !== "boolean") return null;
  return {
    user_id: userId,
    name,
    channel,
    conversation,
    message_id: messageId,
    sender_id: senderId,
    sender_name: senderName,
    sender_is_bot: isBot,
    text,
  };
}

function readOutboxItem(value: unknown, channel: ChannelName): OutboxItem | null {
  if (!isObject(value)) return null;
  const event = readEvent(own(value, "event"), channel);
  const attempts = num(value, "attempts");
  const nextAt = num(value, "nextAt");
  return event === null || attempts === null || nextAt === null ? null : { event, attempts, nextAt };
}
