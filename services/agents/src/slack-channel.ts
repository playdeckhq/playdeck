/**
 * An agent's Slack install (plan 4.10, stage S10), kept in its AgentChannels object (src/channels.ts), and the index of
 * which agent each Slack workspace belongs to, kept in the one object keyed SLACK_INDEX_OBJECT.
 *
 * One distributed Slack app, Playdeck, serves every agent. An owner adds it to one workspace through OAuth v2
 * (src/slack.ts); the bot token is sealed here and never leaves this object except to Slack. A workspace belongs to one
 * agent at a time, since the app's one bot user there can speak for only one. Mentions of the app in a channel
 * (app_mention) and direct messages to it (message.im) from people reach the API as channel events; the answer is
 * posted in the same thread.
 *
 * Every Slack sender is a stranger to the agent, its owner included, until owners can link their own Slack account:
 * the API answers from the owner's public card only (services/api/api/channel_events.py). Nothing here reads a
 * message for orders.
 */

import type { ChannelEvent, ChannelStore, Clock, EventQueue } from "./channels";
import { openToken, randomSecret, readSealedToken, sealToken, secretDigest, secretMatches, type ChannelKeys, type SealedToken } from "./channels-crypto";
import { field } from "./http";
import { logInfo, logWarning } from "./log";
import type { SlackApi, SlackReply } from "./slack-api";
import { eventText } from "./telegram-text";

/* An owner has this long to finish adding the app after the link is made: Slack's own code lasts ten minutes too. */
export const SLACK_STATE_TTL_MS = 10 * 60_000;
/* Messages handed to the API per agent per minute, as for a Telegram bot (src/channels.ts, INBOUND_PER_MINUTE). */
export const SLACK_PER_AGENT_PER_MINUTE = 30;
/* Messages one Slack user may send one agent per minute, so one person cannot use up the agent's share. */
export const SLACK_PER_USER_PER_MINUTE = 5;
/*
 * An answer goes only into a thread someone wrote in within this time, so the API's key alone can never make the bot
 * post anywhere else. The API answers within minutes; a day leaves room for its retries.
 */
export const CONVERSATION_KEPT_MS = 24 * 60 * 60_000;
const CONVERSATIONS_KEPT = 500;
/* chat.postMessage takes about one message a second per channel; here one a second per agent, across its channels. */
export const SLACK_SEND_GAP_MS = 1_000;
/* A delivery waits at most this long for its turn; past it the API is told 429 and when to come back. */
export const SLACK_MAX_SEND_WAIT_MS = 10_000;
/*
 * The longest answer posted, in UTF-16 units, before "<", ">" and "&" are written as entities (at most five units
 * each), so a posted message stays under the 40,000 characters past which Slack truncates (chat.postMessage).
 */
export const SLACK_TEXT_UNITS = 8_000;
/* Event ids seen lately. Slack sends an event up to three more times when it is not acknowledged in 3 seconds. */
const SEEN_KEPT = 500;

export const SLACK_OUTBOX_PREFIX = "slack-outbox:";
export const SLACK_OUTBOX_SEQ_KEY = "slack-outbox-seq";
/* Where the outbox keeps the per-minute counts (src/channels.ts, IntakeLimits). */
export const SLACK_LIMITS_KEY = "slack:limits";
const INSTALL_KEY = "slack:install";
const PENDING_KEY = "slack:pending";
const SEEN_KEY = "slack:seen";
const CONVERSATIONS_KEY = "slack:conversations";
const TEAM_PREFIX = "slack-team:";

/*
 * Slack's answers that mean the bot token no longer works: the app was removed or the token revoked. The install is
 * forgotten, as an app_uninstalled or tokens_revoked event would have it.
 */
const TOKEN_GONE: ReadonlySet<string> = new Set(["invalid_auth", "token_revoked", "account_inactive", "not_authed", "token_expired"]);

interface StoredInstall {
  readonly teamId: string;
  readonly teamName: string;
  readonly botUserId: string;
  readonly appId: string;
  readonly token: SealedToken;
  readonly linkedAt: number;
}

interface StoredPending {
  /** Only the digest of the state's secret part is kept, never the secret. */
  readonly secretDigest: string;
  readonly redirectUri: string;
  readonly expiresAt: number;
}

interface StoredConversation {
  readonly at: number;
  /** Whether the answer goes in a thread: always in a channel; in a direct message only when the question was. */
  readonly thread: boolean;
}

// ---- What the routes exchange with an agent's object (also the RPC surface) ----

export interface SlackView {
  readonly linked: boolean;
  readonly teamId: string | null;
  readonly teamName: string | null;
  readonly linkedAt: number | null;
  readonly pendingExpiresAt: number | null;
}

export interface SlackStartLinkInput {
  readonly agent: string;
  readonly redirectUri: string;
  readonly now: number;
}

export type SlackStartLinkOutcome =
  | { readonly ok: true; readonly secret: string; readonly expiresAt: number }
  | { readonly ok: false; readonly reason: "not_configured" | "already_linked" };

export interface SlackTakeStateInput {
  readonly secret: string;
  readonly now: number;
}

export type SlackTakeStateOutcome = { readonly ok: true; readonly redirectUri: string } | { readonly ok: false };

export interface SlackInstallInput {
  readonly agent: string;
  readonly teamId: string;
  readonly teamName: string;
  readonly botUserId: string;
  readonly appId: string;
  readonly token: string;
  readonly now: number;
}

/** One message from Slack, as the events route read it. `text` is the sender's own words, untrusted. */
export interface SlackIncoming {
  readonly eventId: string;
  readonly teamId: string;
  readonly channel: string;
  readonly kind: "mention" | "direct";
  readonly ts: string;
  readonly threadTs: string | null;
  readonly userId: string;
  readonly userName: string | null;
  readonly text: string;
}

export interface SlackAcceptInput {
  readonly agent: string;
  /** The agent's owner, as the directory has it: the channel event names them. */
  readonly ownerId: string;
  readonly message: SlackIncoming;
  readonly now: number;
}

export type SlackAcceptOutcome =
  | { readonly accepted: true }
  | {
      readonly accepted: false;
      readonly reason: "not_linked" | "other_team" | "own_message" | "duplicate" | "empty" | "too_many" | "outbox_full";
    };

export interface SlackDeliverInput {
  readonly agent: string;
  readonly conversation: string;
  readonly text: string;
  readonly now: number;
}

export type SlackDeliverRefusal =
  | "not_configured"
  | "not_linked"
  | "conversation_unknown"
  | "text_invalid"
  | "token_unreadable"
  | "rate_limited"
  | "slack_rate_limited"
  | "slack_refused"
  | "slack_unavailable";

export type SlackDeliverOutcome =
  | { readonly ok: true; readonly ts: string | null }
  | {
      readonly ok: false;
      readonly reason: SlackDeliverRefusal;
      readonly retryAfterMs: number | null;
      /** Slack's own error, for slack_refused. */
      readonly code: string | null;
      /** The workspace whose install was forgotten because Slack said the token is gone: the index must forget it too. */
      readonly forgottenTeamId: string | null;
    };

export interface SlackUnlinkOutcome {
  readonly unlinked: boolean;
  readonly teamId: string | null;
  readonly teamName: string | null;
  /** Whether Slack said the token is revoked. False when there was none, or Slack could not be reached. */
  readonly revoked: boolean;
}

export interface SlackForgetInput {
  readonly agent: string;
  readonly teamId: string;
  /** For tokens_revoked: the bot users whose tokens went. The install is forgotten only if its bot is one. Null: any. */
  readonly botUserIds: readonly string[] | null;
}

/** One agent's Slack install, as the routes call it: AgentChannels over RPC in production, SlackCore in the tests. */
export interface SlackChannelApi {
  slackView(now: number): Promise<SlackView>;
  slackStartLink(input: SlackStartLinkInput): Promise<SlackStartLinkOutcome>;
  slackTakeState(input: SlackTakeStateInput): Promise<SlackTakeStateOutcome>;
  slackSaveInstall(input: SlackInstallInput): Promise<{ readonly ok: boolean; readonly replacedTeamId: string | null }>;
  slackAccept(input: SlackAcceptInput): Promise<SlackAcceptOutcome>;
  slackDeliver(input: SlackDeliverInput): Promise<SlackDeliverOutcome>;
  slackUnlink(input: { readonly agent: string }): Promise<SlackUnlinkOutcome>;
  /** Forgets the install without asking Slack, which already let it go (app_uninstalled, tokens_revoked). */
  slackForget(input: SlackForgetInput): Promise<{ readonly forgotten: boolean }>;
}

export type SlackClaim = { readonly ok: true } | { readonly ok: false; readonly holder: string };

/** Which agent each workspace belongs to, as the routes call it. */
export interface SlackIndexApi {
  slackTeamAgent(teamId: string): Promise<string | null>;
  /** Takes the workspace for `agent`, unless another agent holds it; `takeFrom` names a holder known to be stale. */
  slackClaimTeam(input: { readonly teamId: string; readonly agent: string; readonly takeFrom: string | null }): Promise<SlackClaim>;
  /** Forgets the workspace, only while it is `agent`'s. */
  slackReleaseTeam(input: { readonly teamId: string; readonly agent: string }): Promise<void>;
}

export interface SlackCoreDeps {
  readonly store: ChannelStore;
  readonly slack: SlackApi;
  readonly outbox: EventQueue;
  readonly keys: () => Promise<ChannelKeys | null>;
  readonly clock: Clock;
}

/** The sealing context of an agent's Slack bot token, so it opens for no other agent and no other workspace. */
function installContext(agent: string, teamId: string): string {
  return `slack-bot-token|${agent}|${teamId}`;
}

export class SlackCore implements SlackChannelApi {
  /* When the bot may post next. Memory only: an object that was evicted had been quiet for a while. */
  #nextSendAt = 0;

  constructor(private readonly deps: SlackCoreDeps) {}

  async slackView(now: number): Promise<SlackView> {
    const install = readInstall(await this.deps.store.get(INSTALL_KEY));
    const pending = readPending(await this.deps.store.get(PENDING_KEY));
    const open = install === null && pending !== null && pending.expiresAt > now ? pending : null;
    return {
      linked: install !== null,
      teamId: install?.teamId ?? null,
      teamName: install?.teamName ?? null,
      linkedAt: install?.linkedAt ?? null,
      pendingExpiresAt: open?.expiresAt ?? null,
    };
  }

  /** A fresh single-use secret for the OAuth state; a link started before stops working. */
  async slackStartLink(input: SlackStartLinkInput): Promise<SlackStartLinkOutcome> {
    if ((await this.deps.keys()) === null) return { ok: false, reason: "not_configured" };
    if (readInstall(await this.deps.store.get(INSTALL_KEY)) !== null) return { ok: false, reason: "already_linked" };
    const secret = randomSecret();
    const expiresAt = input.now + SLACK_STATE_TTL_MS;
    const pending: StoredPending = { secretDigest: await secretDigest(secret), redirectUri: input.redirectUri, expiresAt };
    await this.deps.store.put(PENDING_KEY, pending);
    logInfo("slack_link_started", { agent: input.agent });
    return { ok: true, secret, expiresAt };
  }

  /**
   * Uses up the open state when `secret` is its own and it has not run out. A wrong secret leaves the owner's link
   * open, so nobody who only knows the agent's name can cancel it.
   */
  async slackTakeState(input: SlackTakeStateInput): Promise<SlackTakeStateOutcome> {
    const pending = readPending(await this.deps.store.get(PENDING_KEY));
    if (pending === null) return { ok: false };
    if (pending.expiresAt <= input.now) {
      await this.deps.store.delete(PENDING_KEY);
      return { ok: false };
    }
    if (!(await secretMatches(input.secret, pending.secretDigest))) return { ok: false };
    await this.deps.store.delete(PENDING_KEY);
    return { ok: true, redirectUri: pending.redirectUri };
  }

  async slackSaveInstall(input: SlackInstallInput): Promise<{ readonly ok: boolean; readonly replacedTeamId: string | null }> {
    const keys = await this.deps.keys();
    if (keys === null) return { ok: false, replacedTeamId: null };
    const previous = readInstall(await this.deps.store.get(INSTALL_KEY));
    const install: StoredInstall = {
      teamId: input.teamId,
      teamName: input.teamName,
      botUserId: input.botUserId,
      appId: input.appId,
      token: await sealToken(keys.tokenKey, input.token, installContext(input.agent, input.teamId)),
      linkedAt: input.now,
    };
    // What another workspace said to the agent is not this one's to answer.
    if (previous !== null && previous.teamId !== input.teamId) await this.#forgetMessages();
    await this.deps.store.put(INSTALL_KEY, install);
    await this.deps.store.delete(PENDING_KEY);
    logInfo("slack_linked", { agent: input.agent });
    return { ok: true, replacedTeamId: previous !== null && previous.teamId !== input.teamId ? previous.teamId : null };
  }

  async slackAccept(input: SlackAcceptInput): Promise<SlackAcceptOutcome> {
    const { message, now } = input;
    const store = this.deps.store;
    const install = readInstall(await store.get(INSTALL_KEY));
    if (install === null) return { accepted: false, reason: "not_linked" };
    if (message.teamId !== install.teamId) return { accepted: false, reason: "other_team" };
    if (message.userId === install.botUserId) return { accepted: false, reason: "own_message" };
    const seen = readStrings(await store.get(SEEN_KEY));
    if (seen.includes(message.eventId)) return { accepted: false, reason: "duplicate" };
    // Remembered before anything can drop it, so Slack's retry of a dropped event is dropped as a repeat.
    await store.put(SEEN_KEY, [...seen, message.eventId].slice(-SEEN_KEPT));
    const text = eventText(withoutOwnMention(message.text, install.botUserId)).trim();
    if (text.length === 0) return { accepted: false, reason: "empty" };
    if (await this.deps.outbox.isFull()) return { accepted: false, reason: "outbox_full" };
    if (!(await this.deps.outbox.admit(message.userId, now))) return { accepted: false, reason: "too_many" };
    const threadTs = message.threadTs ?? message.ts;
    const conversation = `${message.channel}:${threadTs}`;
    await this.#rememberConversation(conversation, { at: now, thread: message.kind === "mention" || message.threadTs !== null });
    await this.deps.outbox.enqueue(eventFor(input, conversation, text), now);
    return { accepted: true };
  }

  async slackDeliver(input: SlackDeliverInput): Promise<SlackDeliverOutcome> {
    const keys = await this.deps.keys();
    if (keys === null) return refused("not_configured");
    const install = readInstall(await this.deps.store.get(INSTALL_KEY));
    if (install === null) return refused("not_linked");
    const known = readConversations(await this.deps.store.get(CONVERSATIONS_KEY)).get(input.conversation);
    if (known === undefined || input.now - known.at > CONVERSATION_KEPT_MS) return refused("conversation_unknown");
    const text = slackText(input.text);
    if (text.length === 0) return refused("text_invalid");
    const opened = await openToken(keys.tokenKey, install.token, installContext(input.agent, install.teamId));
    if (!opened.ok) {
      logWarning("slack_token_unreadable", { agent: input.agent });
      return refused("token_unreadable");
    }
    const clock = this.deps.clock;
    const start = Math.max(clock.now(), this.#nextSendAt);
    const wait = start - clock.now();
    if (wait > SLACK_MAX_SEND_WAIT_MS) return { ...refused("rate_limited"), retryAfterMs: wait };
    // The turn is taken before the wait, so a delivery that arrives meanwhile queues behind this one.
    this.#nextSendAt = start + SLACK_SEND_GAP_MS;
    if (wait > 0) await clock.sleep(wait);
    const [channel = "", threadTs = ""] = input.conversation.split(":");
    const reply = await this.deps.slack.postMessage(opened.token, { channel, text, threadTs: known.thread ? threadTs : null });
    return this.#settle(input.agent, install, reply);
  }

  async #settle(agent: string, install: StoredInstall, reply: SlackReply): Promise<SlackDeliverOutcome> {
    if (reply.ok) {
      const ts = field(reply.body, "ts");
      return { ok: true, ts: typeof ts === "string" ? ts : null };
    }
    logWarning("slack_post_failed", { agent, reason: reply.kind === "refused" ? reply.error : reply.reason });
    if (reply.kind === "unavailable") return refused("slack_unavailable");
    if (reply.status === 429) return { ...refused("slack_rate_limited"), retryAfterMs: reply.retryAfterMs ?? SLACK_SEND_GAP_MS };
    if (TOKEN_GONE.has(reply.error)) {
      await this.#forgetInstall();
      logInfo("slack_install_forgotten", { agent, reason: reply.error });
      return { ...refused("not_linked"), forgottenTeamId: install.teamId };
    }
    return { ...refused("slack_refused"), code: reply.error };
  }

  /**
   * Revokes the bot token while it still opens, then forgets the install and everything learned from it. The token is
   * forgotten whether or not Slack could be reached.
   */
  async slackUnlink(input: { readonly agent: string }): Promise<SlackUnlinkOutcome> {
    const install = readInstall(await this.deps.store.get(INSTALL_KEY));
    await this.deps.store.delete(PENDING_KEY);
    if (install === null) {
      await this.#forgetMessages();
      return { unlinked: false, teamId: null, teamName: null, revoked: false };
    }
    const revoked = await this.#revoke(input.agent, install);
    await this.#forgetInstall();
    logInfo("slack_unlinked", { agent: input.agent, revoked });
    return { unlinked: true, teamId: install.teamId, teamName: install.teamName, revoked };
  }

  async slackForget(input: SlackForgetInput): Promise<{ readonly forgotten: boolean }> {
    const install = readInstall(await this.deps.store.get(INSTALL_KEY));
    if (install === null || install.teamId !== input.teamId) return { forgotten: false };
    if (input.botUserIds !== null && !input.botUserIds.includes(install.botUserId)) return { forgotten: false };
    await this.#forgetInstall();
    logInfo("slack_install_forgotten", { agent: input.agent, reason: input.botUserIds === null ? "uninstalled" : "revoked" });
    return { forgotten: true };
  }

  async #revoke(agent: string, install: StoredInstall): Promise<boolean> {
    const keys = await this.deps.keys();
    if (keys === null) return false;
    const opened = await openToken(keys.tokenKey, install.token, installContext(agent, install.teamId));
    if (!opened.ok) return false;
    const reply = await this.deps.slack.revoke(opened.token);
    if (reply.ok) return field(reply.body, "revoked") === true;
    // Already revoked or removed in Slack: nothing is left to revoke.
    if (reply.kind === "refused" && TOKEN_GONE.has(reply.error)) return true;
    logWarning("slack_revoke_failed", { agent, reason: reply.kind === "refused" ? reply.error : reply.reason });
    return false;
  }

  async #forgetInstall(): Promise<void> {
    await this.deps.store.delete(INSTALL_KEY);
    await this.#forgetMessages();
  }

  /** Every event id, thread and waiting event learned from an install. */
  async #forgetMessages(): Promise<void> {
    await this.deps.store.delete(SEEN_KEY);
    await this.deps.store.delete(CONVERSATIONS_KEY);
    await this.deps.outbox.clear();
  }

  async #rememberConversation(conversation: string, entry: StoredConversation): Promise<void> {
    const conversations = readConversations(await this.deps.store.get(CONVERSATIONS_KEY));
    conversations.delete(conversation);
    conversations.set(conversation, entry);
    const kept = [...conversations].filter(([, known]) => entry.at - known.at <= CONVERSATION_KEPT_MS).slice(-CONVERSATIONS_KEPT);
    await this.deps.store.put(CONVERSATIONS_KEY, kept);
  }
}

function refused(reason: SlackDeliverRefusal): Extract<SlackDeliverOutcome, { ok: false }> {
  return { ok: false, reason, retryAfterMs: null, code: null, forgottenTeamId: null };
}

function eventFor(input: SlackAcceptInput, conversation: string, text: string): ChannelEvent {
  const { message } = input;
  return {
    user_id: input.ownerId,
    name: input.agent,
    channel: "slack",
    conversation,
    message_id: message.ts,
    sender_id: message.userId,
    sender_name: message.userName ?? message.userId,
    // Messages from bots and apps (bot_id, or any subtype) never get this far (src/slack.ts, readMessage).
    sender_is_bot: false,
    text,
  };
}

/* Matches runs of spaces and tabs left where a mention was taken out. */
const SPACE_RUN_PATTERN = /[ \t]{2,}/g;

/**
 * The message without the mention that woke the app: `<@BOTID>`, or `<@BOTID|name>`, wherever it stands. The id was
 * checked as a Slack id (capitals and digits only), so it is safe inside a pattern.
 */
function withoutOwnMention(text: string, botUserId: string): string {
  // Matches <@BOTID> and <@BOTID|label>: Slack's markup for a mention of the app's own bot user.
  const mention = new RegExp(`<@${botUserId}(?:\\|[^>]*)?>`, "g");
  return text.replace(mention, " ").replace(SPACE_RUN_PATTERN, " ");
}

/**
 * The answer as Slack must receive it: trimmed, cut to SLACK_TEXT_UNITS (ending "…", never inside a surrogate pair),
 * then "&", "<" and ">" written as entities. Slack reads `<!channel>`, `<!everyone>` and `<@U…>` as mentions, and an
 * answer to a stranger's question must never ping anyone.
 */
export function slackText(text: string): string {
  let trimmed = text.trim();
  if (trimmed.length > SLACK_TEXT_UNITS) {
    let end = SLACK_TEXT_UNITS - 1;
    const last = trimmed.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    trimmed = `${trimmed.slice(0, end).trimEnd()}…`;
  }
  return trimmed.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

// ---- The workspace index ----

export class SlackIndex implements SlackIndexApi {
  constructor(private readonly store: ChannelStore) {}

  async slackTeamAgent(teamId: string): Promise<string | null> {
    const agent = await this.store.get(`${TEAM_PREFIX}${teamId}`);
    return typeof agent === "string" ? agent : null;
  }

  async slackClaimTeam(input: { readonly teamId: string; readonly agent: string; readonly takeFrom: string | null }): Promise<SlackClaim> {
    const holder = await this.slackTeamAgent(input.teamId);
    if (holder !== null && holder !== input.agent && holder !== input.takeFrom) return { ok: false, holder };
    await this.store.put(`${TEAM_PREFIX}${input.teamId}`, input.agent);
    return { ok: true };
  }

  async slackReleaseTeam(input: { readonly teamId: string; readonly agent: string }): Promise<void> {
    if ((await this.slackTeamAgent(input.teamId)) === input.agent) await this.store.delete(`${TEAM_PREFIX}${input.teamId}`);
  }
}

// ---- Reading what storage holds: a bad row is treated as absent, never trusted ----

function readInstall(value: unknown): StoredInstall | null {
  if (typeof value !== "object" || value === null) return null;
  const teamId = field(value, "teamId");
  const teamName = field(value, "teamName");
  const botUserId = field(value, "botUserId");
  const appId = field(value, "appId");
  const token = readSealedToken(field(value, "token"));
  const linkedAt = field(value, "linkedAt");
  if (typeof teamId !== "string" || typeof teamName !== "string" || typeof botUserId !== "string" || typeof appId !== "string") return null;
  if (token === null || typeof linkedAt !== "number") return null;
  return { teamId, teamName, botUserId, appId, token, linkedAt };
}

function readPending(value: unknown): StoredPending | null {
  if (typeof value !== "object" || value === null) return null;
  const digest = field(value, "secretDigest");
  const redirectUri = field(value, "redirectUri");
  const expiresAt = field(value, "expiresAt");
  if (typeof digest !== "string" || typeof redirectUri !== "string" || typeof expiresAt !== "number") return null;
  return { secretDigest: digest, redirectUri, expiresAt };
}

function readStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function readConversations(value: unknown): Map<string, StoredConversation> {
  const conversations = new Map<string, StoredConversation>();
  if (!Array.isArray(value)) return conversations;
  for (const entry of value) {
    if (!Array.isArray(entry)) continue;
    const [conversation, known] = entry;
    if (typeof conversation !== "string" || typeof known !== "object" || known === null) continue;
    const at = field(known, "at");
    const thread = field(known, "thread");
    if (typeof at === "number" && typeof thread === "boolean") conversations.set(conversation, { at, thread });
  }
  return conversations;
}
