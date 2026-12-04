/**
 * An agent's open Discord questions (plan 4.10, stage S10), kept in its AgentChannels object (src/channels.ts).
 *
 * Someone types `/ask agent:<name> question:<text>` where the Playdeck application is installed. The route
 * (src/discord.ts) checks Discord's signature and the agent, then hands the question here: the interaction's token is
 * sealed and kept for its documented lifetime of 15 minutes (interactions/receiving-and-responding), the question goes
 * to the API as a channel event, and the answer later edits the deferred response in place. The token is deleted once
 * it has been used, or when it runs out, whichever comes first.
 *
 * Every Discord asker is a stranger to the agent: the API answers from the owner's public card only
 * (services/api/api/channel_events.py), and nothing here reads the question for orders.
 */

import type { ChannelEvent, ChannelStore, DropReason, EventQueue } from "./channels";
import { openToken, readSealedToken, sealToken, type ChannelKeys, type SealedToken } from "./channels-crypto";
import type { DiscordApi, DiscordReply, LinkButton } from "./discord-api";
import { field } from "./http";
import { logInfo, logWarning } from "./log";

/* An interaction token is valid for 15 minutes (receiving-and-responding); it is not kept a moment longer. */
export const INTERACTION_TOKEN_MS = 15 * 60_000;
/* Questions handed to the API per agent per minute, as for a Telegram bot (src/channels.ts, INBOUND_PER_MINUTE). */
export const DISCORD_PER_AGENT_PER_MINUTE = 30;
/* Questions one Discord account may ask one agent per minute, so one person cannot use up the agent's share. */
export const DISCORD_PER_USER_PER_MINUTE = 5;
/* Where the outbox keeps those counts (src/channels.ts, IntakeLimits). */
export const DISCORD_LIMITS_KEY = "discord:limits";
/* Questions waiting for their answer at once. Each holds a sealed token, so the count is held low. */
export const DISCORD_OPEN_MAX = 100;
/* A message's content is at most 2000 characters (resources/webhook); counted in UTF-16 units, never fewer. */
export const DISCORD_CONTENT_UNITS = 2000;
/* Interaction ids seen lately: a request sent again with its signature is a repeat, never a second question. */
const SEEN_KEPT = 200;

export const DISCORD_OUTBOX_PREFIX = "discord-outbox:";
export const DISCORD_OUTBOX_SEQ_KEY = "discord-outbox-seq";
const OPEN_PREFIX = "discord:open:";
const SEEN_KEY = "discord:seen";

/* What someone is told when the agent will not take their question, worded as the API words it. */
export const NOT_TAKING_QUESTIONS = "This agent is not taking questions here.";
export const COULD_NOT_ANSWER = "I can't answer just now. Try again later.";
export const TOO_MANY_QUESTIONS = "Too many questions just now. Try again in a minute.";

/** One /ask, as the route read it from a verified interaction. Every text field is the asker's own, untrusted. */
export interface DiscordAsk {
  readonly interactionId: string;
  readonly token: string;
  readonly userId: string;
  readonly userName: string;
  readonly question: string;
}

export interface DiscordAcceptInput {
  readonly agent: string;
  /** The agent's owner, as the directory has it: the channel event names them. */
  readonly ownerId: string;
  readonly ask: DiscordAsk;
  readonly now: number;
}

export type DiscordAcceptOutcome =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly reason: "not_configured" | "duplicate" | "too_many" | "busy" };

export interface DiscordDeliverInput {
  readonly agent: string;
  /** The interaction id: one question, one answer. */
  readonly conversation: string;
  readonly text: string;
  /** A link button to the agent's public page, when the agent domain is set. */
  readonly button: LinkButton | null;
  readonly now: number;
}

export type DiscordDeliverRefusal =
  | "not_configured"
  | "conversation_unknown"
  | "text_invalid"
  | "token_unreadable"
  | "discord_rate_limited"
  | "discord_refused"
  | "discord_unavailable";

export type DiscordDeliverOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: DiscordDeliverRefusal; readonly retryAfterMs: number | null };

/** One agent's Discord questions, as the routes call them: AgentChannels over RPC in production, DiscordCore in tests. */
export interface DiscordChannelApi {
  discordAccept(input: DiscordAcceptInput): Promise<DiscordAcceptOutcome>;
  discordDeliver(input: DiscordDeliverInput): Promise<DiscordDeliverOutcome>;
  /** Forgets every open question, its token and every waiting event: for an agent switched off for good. */
  discordForget(input: { readonly agent: string }): Promise<{ readonly forgotten: number }>;
}

export interface DiscordCoreDeps {
  readonly store: ChannelStore;
  readonly discord: DiscordApi;
  readonly outbox: EventQueue;
  readonly keys: () => Promise<ChannelKeys | null>;
  readonly applicationId: () => string | undefined;
}

interface OpenQuestion {
  readonly token: SealedToken;
  readonly askerId: string;
  readonly expiresAt: number;
}

/** The sealing context of one interaction's token, so it opens for no other agent and no other interaction. */
function interactionContext(agent: string, interactionId: string): string {
  return `discord-interaction-token|${agent}|${interactionId}`;
}

export class DiscordCore implements DiscordChannelApi {
  constructor(private readonly deps: DiscordCoreDeps) {}

  async discordAccept(input: DiscordAcceptInput): Promise<DiscordAcceptOutcome> {
    const { ask, now } = input;
    const store = this.deps.store;
    const keys = await this.deps.keys();
    if (keys === null || this.deps.applicationId() === undefined) return { accepted: false, reason: "not_configured" };
    await this.prune(now);
    const seen = readStrings(await store.get(SEEN_KEY));
    if (seen.includes(ask.interactionId)) return { accepted: false, reason: "duplicate" };
    await store.put(SEEN_KEY, [...seen, ask.interactionId].slice(-SEEN_KEPT));
    const open = await store.list(OPEN_PREFIX, DISCORD_OPEN_MAX);
    if (open.size >= DISCORD_OPEN_MAX || (await this.deps.outbox.isFull())) return { accepted: false, reason: "busy" };
    if (!(await this.deps.outbox.admit(ask.userId, now))) return { accepted: false, reason: "too_many" };
    const expiresAt = now + INTERACTION_TOKEN_MS;
    const question: OpenQuestion = {
      token: await sealToken(keys.tokenKey, ask.token, interactionContext(input.agent, ask.interactionId)),
      askerId: ask.userId,
      expiresAt,
    };
    await store.put(`${OPEN_PREFIX}${ask.interactionId}`, question);
    // The alarm also forgets tokens that ran out; enqueue below may bring it forward, never past this.
    const alarm = await store.getAlarm();
    if (alarm === null || alarm > expiresAt) await store.setAlarm(expiresAt);
    await this.deps.outbox.enqueue(eventFor(input), now);
    return { accepted: true };
  }

  async discordDeliver(input: DiscordDeliverInput): Promise<DiscordDeliverOutcome> {
    const keys = await this.deps.keys();
    const applicationId = this.deps.applicationId();
    if (keys === null || applicationId === undefined) return refused("not_configured");
    const content = cutContent(input.text);
    if (content.length === 0) return refused("text_invalid");
    const opened = await this.#openQuestion(keys, input.agent, input.conversation, input.now);
    if (opened === "unknown") return refused("conversation_unknown");
    if (opened === "unreadable") return refused("token_unreadable");
    const reply = await this.deps.discord.editOriginal(applicationId, opened, { content, button: input.button });
    return this.#settle(input.agent, input.conversation, reply);
  }

  async discordForget(input: { readonly agent: string }): Promise<{ readonly forgotten: number }> {
    const store = this.deps.store;
    let forgotten = 0;
    for (const key of (await store.list(OPEN_PREFIX, DISCORD_OPEN_MAX)).keys()) {
      if (await store.delete(key)) forgotten += 1;
    }
    await store.delete(SEEN_KEY);
    await this.deps.outbox.clear();
    if (forgotten > 0) logInfo("discord_questions_forgotten", { agent: input.agent, count: forgotten });
    return { forgotten };
  }

  /**
   * Deletes every token past its 15 minutes. Returns when the next one runs out, or null when none is held, so the
   * object's alarm comes back exactly then.
   */
  async prune(now: number): Promise<number | null> {
    const store = this.deps.store;
    let next: number | null = null;
    for (const [key, value] of await store.list(OPEN_PREFIX, DISCORD_OPEN_MAX)) {
      const question = readOpenQuestion(value);
      if (question === null || question.expiresAt <= now) {
        await store.delete(key);
        continue;
      }
      next = next === null ? question.expiresAt : Math.min(next, question.expiresAt);
    }
    return next;
  }

  /**
   * Tells the asker why no answer is coming, so they are not left watching a loading state until the token runs out.
   * For the outbox's onDropped (src/channels.ts, EventOutbox).
   */
  async tellDropped(event: ChannelEvent, reason: DropReason, now: number): Promise<void> {
    const keys = await this.deps.keys();
    const applicationId = this.deps.applicationId();
    if (keys === null || applicationId === undefined) return;
    const opened = await this.#openQuestion(keys, event.name, event.conversation, now);
    if (opened === "unknown" || opened === "unreadable") return;
    const content = reason === "guard" ? NOT_TAKING_QUESTIONS : COULD_NOT_ANSWER;
    const reply = await this.deps.discord.editOriginal(applicationId, opened, { content, button: null });
    await this.#settle(event.name, event.conversation, reply);
  }

  /** The open question's token, or why there is none. A token that does not open is deleted: it never will. */
  async #openQuestion(keys: ChannelKeys, agent: string, interactionId: string, now: number): Promise<string | "unknown" | "unreadable"> {
    const key = `${OPEN_PREFIX}${interactionId}`;
    const question = readOpenQuestion(await this.deps.store.get(key));
    if (question === null) return "unknown";
    if (question.expiresAt <= now) {
      await this.deps.store.delete(key);
      return "unknown";
    }
    const opened = await openToken(keys.tokenKey, question.token, interactionContext(agent, interactionId));
    if (opened.ok) return opened.token;
    await this.deps.store.delete(key);
    logWarning("discord_token_unreadable", { agent });
    return "unreadable";
  }

  /** What Discord's answer to an edit means. A used token, or one Discord no longer knows, is deleted at once. */
  async #settle(agent: string, interactionId: string, reply: DiscordReply): Promise<DiscordDeliverOutcome> {
    const key = `${OPEN_PREFIX}${interactionId}`;
    if (reply.ok) {
      await this.deps.store.delete(key);
      return { ok: true };
    }
    logWarning("discord_edit_failed", { agent, reason: reply.kind === "refused" ? `status_${reply.status}` : reply.reason });
    if (reply.kind === "unavailable") return refused("discord_unavailable");
    if (reply.status === 429) return { ok: false, reason: "discord_rate_limited", retryAfterMs: reply.retryAfterMs ?? 1000 };
    // 401 and 404: the token ran out early or the response is gone (Unknown Webhook, Invalid Webhook Token).
    if (reply.status === 401 || reply.status === 404) {
      await this.deps.store.delete(key);
      return refused("conversation_unknown");
    }
    return refused("discord_refused");
  }
}

function refused(reason: DiscordDeliverRefusal): DiscordDeliverOutcome {
  return { ok: false, reason, retryAfterMs: null };
}

function eventFor(input: DiscordAcceptInput): ChannelEvent {
  const { ask } = input;
  return {
    user_id: input.ownerId,
    name: input.agent,
    channel: "discord",
    conversation: ask.interactionId,
    message_id: ask.interactionId,
    sender_id: ask.userId,
    sender_name: ask.userName,
    // Only a person can run a slash command.
    sender_is_bot: false,
    text: ask.question,
  };
}

/**
 * `text` trimmed and cut to DISCORD_CONTENT_UNITS, ending with "…" when cut, never inside a surrogate pair. The API
 * already cuts its replies to fit (agent/channel_client.py); this keeps a longer one from being refused outright.
 */
export function cutContent(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= DISCORD_CONTENT_UNITS) return trimmed;
  let end = DISCORD_CONTENT_UNITS - 1;
  const last = trimmed.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${trimmed.slice(0, end).trimEnd()}…`;
}

// ---- Reading what storage holds: a bad row is treated as absent, never trusted ----

function readOpenQuestion(value: unknown): OpenQuestion | null {
  if (typeof value !== "object" || value === null) return null;
  const token = readSealedToken(field(value, "token"));
  const askerId = field(value, "askerId");
  const expiresAt = field(value, "expiresAt");
  if (token === null || typeof askerId !== "string" || typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return null;
  return { token, askerId, expiresAt };
}

function readStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
