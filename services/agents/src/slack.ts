/**
 * The Slack routes (plan 4.10, stage S10). One distributed Slack app, Playdeck, serves every agent. An owner adds it to
 * one workspace for their agent; after that, people who mention the app in a channel it is in, or write to it
 * directly, reach the agent, and the answer comes in the same thread. Every Slack sender is a stranger to the agent,
 * the owner too, until owners can link their own Slack account (services/api/api/channel_events.py).
 *
 *   POST   /internal/agents/:name/slack/link      API: start an install; answers the authorize link the owner opens
 *   GET    /slack/oauth/callback                  the owner's browser, back from Slack: finishes the install
 *   POST   /slack/events                          Slack: Events API; signature checked before anything else
 *   GET    /internal/agents/:name/slack           API: linked or not, and the workspace's name (never the token)
 *   DELETE /internal/agents/:name/slack           API: unlink (auth.revoke, then forget the token)
 *   POST   /internal/agents/:name/slack/deliver   API: post the agent's answer in a thread
 *
 * Bot scopes, and why each: app_mentions:read (the app_mention event, when someone mentions the app in a channel it
 * is in), im:history (the message.im event, a direct message to the app), chat:write (post the answer). Nothing
 * else: the app reads no channel history, no user list and no files.
 *
 * Fail closed throughout: without AGENT_CHANNELS, a usable CHANNEL_TOKEN_KEY, SLACK_CLIENT_ID, SLACK_CLIENT_SECRET and
 * SLACK_SIGNING_SECRET every route answers 503 not_configured.
 */

import type { ChannelKeys } from "./channels-crypto";
import { channelKeysFor } from "./channels-crypto";
import { CHANNEL_POWER, MAX_DELIVER_UNITS, SLACK_INDEX_OBJECT, cleanDisplayName, nonEmpty, type ChannelEnv } from "./channels";
import { findByName } from "./directory";
import type { Env } from "./env";
import { bodyOf, entryFor, type Handler, type RouteContext } from "./handlers";
import { field, json, notFound, readJsonObject, refuse } from "./http";
import type { Refusal } from "./levels";
import { logInfo, logWarning } from "./log";
import { isWellFormedName } from "./names";
import { parseObject, readRawBody } from "./discord";
import {
  OAUTH_CODE_PATTERN,
  SLACK_ID_PATTERN,
  SLACK_TS_PATTERN,
  fetchSlackApi,
  readInstall,
  verifySlackRequest,
  type SlackApi,
} from "./slack-api";
import type { SlackChannelApi, SlackDeliverRefusal, SlackIncoming, SlackIndexApi } from "./slack-channel";

export const CALLBACK_PATH = "/slack/oauth/callback";
const AUTHORIZE_URL = "https://slack.com/oauth/v2/authorize";
/* The bot scopes asked for at install; see the header for why each. Slack takes them comma-separated. */
export const BOT_SCOPES = ["app_mentions:read", "im:history", "chat:write"] as const;
/*
 * An event with a long message and its blocks fits easily. Past this the request is refused unread, and Slack's
 * retries are refused the same way.
 */
const MAX_EVENT_BYTES = 256 * 1024;
/* A delivery's text is at most MAX_DELIVER_UNITS; written as JSON with every character escaped it is under this. */
const MAX_DELIVER_BODY_BYTES = 96 * 1024;
/* Slack's url_verification challenge is a short random string; anything long is not one. */
const MAX_CHALLENGE_CHARS = 200;

/* Matches the OAuth state this Worker hands out: an agent's name, a dot, then 43 base64url characters of secret. */
const STATE_PATTERN = /^([a-z0-9-]{3,30})\.([A-Za-z0-9_-]{43})$/;
/* Matches a conversation as this Worker writes it in a channel event: a channel id, a colon, the thread's ts. */
const CONVERSATION_PATTERN = /^([A-Z0-9]{2,32}):([0-9]{1,12}\.[0-9]{1,8})$/;
/* Matches an Events API event id: letters and digits ("Ev" and then capitals and digits, in Slack's examples). */
const EVENT_ID_PATTERN = /^[A-Za-z0-9]{2,64}$/;

/* What the owner reads in the browser tab after Slack sends them back. Plain text: nothing on it runs. */
const PAGE_LINKED = (agent: string, team: string): string =>
  `Slack is linked to ${agent}${team.length > 0 ? ` in ${team}` : ""}. You can close this tab and go back to the app.`;
const PAGE_NOT_VALID = "This link is not valid any more. Start again from your agent's Channels page.";
const PAGE_CANCELLED = "Nothing was added to Slack. You can close this tab.";
const PAGE_TAKEN = "That Slack workspace already belongs to another agent, so nothing changed.";
const PAGE_ORGANIZATION = "Add the app to one workspace, not a whole organization. Nothing changed.";
const PAGE_FAILED = "Slack could not finish adding the app just now. Start again from your agent's Channels page.";
const PAGE_OFF = "Slack is not switched on here yet.";

/** Where the routes find what they need. Production: the AGENT_CHANNELS namespace and the Worker's secrets. */
export interface SlackRouteDeps {
  channelsFor(env: Env, agent: string): SlackChannelApi | null;
  index(env: Env): SlackIndexApi | null;
  keys(env: Env): Promise<ChannelKeys | null>;
  app(env: Env): SlackApp | null;
  readonly slack: SlackApi;
}

export interface SlackApp {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly signingSecret: string;
}

export const productionSlackDeps: SlackRouteDeps = {
  channelsFor(env, agent) {
    const bindings: ChannelEnv = env;
    return bindings.AGENT_CHANNELS === undefined ? null : bindings.AGENT_CHANNELS.getByName(agent);
  },
  index(env) {
    const bindings: ChannelEnv = env;
    return bindings.AGENT_CHANNELS === undefined ? null : bindings.AGENT_CHANNELS.getByName(SLACK_INDEX_OBJECT);
  },
  keys: (env) => channelKeysFor(env.CHANNEL_TOKEN_KEY),
  app(env) {
    const clientId = nonEmpty(env.SLACK_CLIENT_ID);
    const clientSecret = nonEmpty(env.SLACK_CLIENT_SECRET);
    const signingSecret = nonEmpty(env.SLACK_SIGNING_SECRET);
    if (clientId === undefined || clientSecret === undefined || signingSecret === undefined) return null;
    return { clientId, clientSecret, signingSecret };
  },
  slack: fetchSlackApi,
};

interface Setup {
  readonly app: SlackApp;
  readonly index: SlackIndexApi;
  readonly channelsFor: (agent: string) => SlackChannelApi;
}

/** Everything the Slack routes need, or null when something is missing (the route answers 503 not_configured). */
async function setupFor(env: Env, deps: SlackRouteDeps): Promise<Setup | null> {
  const app = deps.app(env);
  const index = deps.index(env);
  const keys = await deps.keys(env);
  if (app === null || index === null || keys === null) return null;
  const channelsFor = (agent: string): SlackChannelApi => {
    const channels = deps.channelsFor(env, agent);
    // The same binding gave the index, so it gives every agent's object too.
    if (channels === null) throw new Error("AGENT_CHANNELS gave the Slack index but not an agent's object");
    return channels;
  };
  return { app, index, channelsFor };
}

function notConfigured(): Response {
  return refuse(503, "not_configured");
}

/** An empty 200: Slack takes the event as delivered and does not send it again. */
function received(): Response {
  return new Response(null, { status: 200, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}

function dropped(reason: string, agent: string | null = null): Response {
  logInfo("slack_event_dropped", agent === null ? { reason } : { agent, reason });
  return received();
}

/** A plain-text page for the owner's browser: nothing on it runs, links nowhere, and the URL's code never leaves. */
function page(status: number, text: string): Response {
  return new Response(text, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
      // The callback's address holds the OAuth code and state; no later request may carry it in a Referer.
      "Referrer-Policy": "no-referrer",
    },
  });
}

/** The origin a request reached this Worker on, when it is HTTPS (Slack's redirect_uri must be HTTPS). */
function httpsOrigin(request: Request): string | null {
  const url = new URL(request.url);
  return url.protocol === "https:" ? url.origin : null;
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

/** The body's guard for channels, for the API's calls: a stored level too low is asked about again. */
async function channelGuard(env: Env, agent: string): Promise<{ readonly allowed: boolean; readonly reason: Refusal | null }> {
  const body = await bodyOf(env, agent);
  let verdict = await body.guard(CHANNEL_POWER, { recheck: false });
  if (!verdict.allowed && verdict.reason === "level") verdict = await body.guard(CHANNEL_POWER);
  return verdict.allowed ? { allowed: true, reason: null } : { allowed: false, reason: verdict.reason };
}

// ---- Reading Slack's events ----

/**
 * A message from a person that the agent should see: an app_mention, or a direct message to the app (message.im).
 * Null for everything else, and for anything an app or a bot sent (bot_id), and every message subtype (edits,
 * deletions, joins, file shares, broadcasts): only a person's own new words reach the agent.
 */
export function readMessage(envelope: object, teamId: string): SlackIncoming | null {
  const eventId = field(envelope, "event_id");
  const event = field(envelope, "event");
  if (typeof eventId !== "string" || !EVENT_ID_PATTERN.test(eventId)) return null;
  if (typeof event !== "object" || event === null) return null;
  const type = field(event, "type");
  const kind = type === "app_mention" ? "mention" : type === "message" && field(event, "channel_type") === "im" ? "direct" : null;
  if (kind === null) return null;
  if (field(event, "subtype") !== undefined || field(event, "bot_id") !== undefined || field(event, "bot_profile") !== undefined) return null;
  const userId = field(event, "user");
  const channel = field(event, "channel");
  const ts = field(event, "ts");
  const threadTs = field(event, "thread_ts") ?? null;
  const text = field(event, "text");
  if (typeof userId !== "string" || !SLACK_ID_PATTERN.test(userId)) return null;
  if (typeof channel !== "string" || !SLACK_ID_PATTERN.test(channel)) return null;
  if (typeof ts !== "string" || !SLACK_TS_PATTERN.test(ts) || typeof text !== "string") return null;
  if (threadTs !== null && (typeof threadTs !== "string" || !SLACK_TS_PATTERN.test(threadTs))) return null;
  return { eventId, teamId, channel, kind, ts, threadTs, userId, userName: profileName(event), text };
}

/* The sender's name when the event carries their profile (message events sometimes do), cleaned and cut to 64. */
function profileName(event: object): string | null {
  const profile = field(event, "user_profile");
  if (typeof profile !== "object" || profile === null) return null;
  for (const key of ["display_name", "real_name"]) {
    const value = field(profile, key);
    const cleaned = typeof value === "string" ? cleanDisplayName(value) : "";
    if (cleaned.length > 0) return cleaned;
  }
  return null;
}

/**
 * The workspace an event belongs to: the installation it was delivered for (`authorizations[0].team_id`), else the
 * envelope's `team_id`. In a channel shared between workspaces the two can differ, and the install is what maps to an
 * agent.
 */
function teamOf(envelope: object): string | null {
  const authorizations = field(envelope, "authorizations");
  const first: unknown = Array.isArray(authorizations) ? authorizations[0] : undefined;
  const authorized = typeof first === "object" && first !== null ? field(first, "team_id") : undefined;
  const team = typeof authorized === "string" ? authorized : field(envelope, "team_id");
  return typeof team === "string" && SLACK_ID_PATTERN.test(team) ? team : null;
}

// ---- The routes ----

export interface SlackHandlers {
  readonly slackLink: Handler;
  readonly slackCallback: Handler;
  readonly slackEvents: Handler;
  readonly slackStatus: Handler;
  readonly slackUnlink: Handler;
  readonly slackDeliver: Handler;
}

export function makeSlackHandlers(deps: SlackRouteDeps): SlackHandlers {
  /** A single-use install link for a verified owner's agent, good for 10 minutes. */
  const slackLink: Handler = async (context) => {
    const entry = await entryFor(context);
    if (entry === null) return notFound();
    if (entry.state === "creating") return refuse(409, "not_ready");
    if (entry.state === "off") return refuse(410, "off");
    const setup = await setupFor(context.env, deps);
    if (setup === null) return notConfigured();
    const origin = httpsOrigin(context.request);
    if (origin === null) return refuse(400, "origin_not_https");
    const verdict = await channelGuard(context.env, entry.name);
    if (verdict.reason !== null) return guardRefusal(verdict.reason);
    const redirectUri = `${origin}${CALLBACK_PATH}`;
    const outcome = await setup.channelsFor(entry.name).slackStartLink({ agent: entry.name, redirectUri, now: context.now });
    if (!outcome.ok) return outcome.reason === "already_linked" ? refuse(409, "already_linked") : notConfigured();
    const query = new URLSearchParams({
      client_id: setup.app.clientId,
      scope: BOT_SCOPES.join(","),
      redirect_uri: redirectUri,
      // The agent's name is not secret (it is on its public page); only the secret part opens the install.
      state: `${entry.name}.${outcome.secret}`,
    });
    return json(200, { name: entry.name, link: `${AUTHORIZE_URL}?${query.toString()}`, expires_at: outcome.expiresAt });
  };

  /**
   * Slack sends the owner's browser back here with `code` and `state` (or `error` when they cancelled). The state is
   * checked and used up first, then the code is exchanged, the token sealed in the agent's object and the workspace
   * mapped to the agent. Nothing from the address is logged.
   */
  const slackCallback: Handler = async (context) => {
    const setup = await setupFor(context.env, deps);
    if (setup === null) return page(503, PAGE_OFF);
    const url = new URL(context.request.url);
    const state = STATE_PATTERN.exec(url.searchParams.get("state") ?? "");
    const agent = state?.[1];
    const secret = state?.[2];
    if (agent === undefined || secret === undefined || !isWellFormedName(agent)) return page(400, PAGE_NOT_VALID);
    const entry = await findByName(context.env.DIRECTORY, agent);
    if (entry === null || entry.state !== "active") return page(400, PAGE_NOT_VALID);
    const channels = setup.channelsFor(agent);
    const taken = await channels.slackTakeState({ secret, now: context.now });
    if (!taken.ok) return page(400, PAGE_NOT_VALID);
    if (url.searchParams.has("error")) return page(200, PAGE_CANCELLED);
    const code = url.searchParams.get("code") ?? "";
    if (!OAUTH_CODE_PATTERN.test(code)) return page(400, PAGE_NOT_VALID);
    const verdict = await channelGuard(context.env, agent);
    if (!verdict.allowed) return page(403, PAGE_NOT_VALID);
    return finishInstall(context, setup, { agent, code, redirectUri: taken.redirectUri });
  };

  async function finishInstall(
    context: RouteContext,
    setup: Setup,
    input: { readonly agent: string; readonly code: string; readonly redirectUri: string },
  ): Promise<Response> {
    const { agent } = input;
    const reply = await deps.slack.exchangeCode({
      clientId: setup.app.clientId,
      clientSecret: setup.app.clientSecret,
      code: input.code,
      redirectUri: input.redirectUri,
    });
    if (!reply.ok) {
      logWarning("slack_exchange_failed", { agent, reason: reply.kind === "refused" ? reply.error : reply.reason });
      return page(502, PAGE_FAILED);
    }
    const install = readInstall(reply.body);
    if (install === null) {
      logWarning("slack_exchange_unreadable", { agent });
      return page(502, PAGE_FAILED);
    }
    // An install for a whole organization has no one workspace to map, so it is not kept, nor left working in Slack.
    if (install.enterprise) {
      const revoked = await deps.slack.revoke(install.token);
      if (!revoked.ok) logWarning("slack_revoke_failed", { agent, reason: revoked.kind === "refused" ? revoked.error : revoked.reason });
      return page(409, PAGE_ORGANIZATION);
    }
    const claim = await claimWorkspace(context, setup, install.teamId, agent);
    if (!claim) return page(409, PAGE_TAKEN);
    const saved = await setup.channelsFor(agent).slackSaveInstall({
      agent,
      teamId: install.teamId,
      teamName: cleanDisplayName(install.teamName),
      botUserId: install.botUserId,
      appId: install.appId,
      token: install.token,
      now: context.now,
    });
    if (!saved.ok) {
      await setup.index.slackReleaseTeam({ teamId: install.teamId, agent });
      return page(503, PAGE_OFF);
    }
    if (saved.replacedTeamId !== null) await setup.index.slackReleaseTeam({ teamId: saved.replacedTeamId, agent });
    logInfo("slack_install_saved", { agent });
    return page(200, PAGE_LINKED(agent, cleanDisplayName(install.teamName)));
  }

  /**
   * Takes the workspace for `agent`. One held by another agent stays theirs, unless that agent's own object no longer
   * has an install there (a removal that reached the agent but not the index), or that agent is gone for good (it
   * would otherwise hold the workspace until someone there wrote to it, and its owner cannot unlink it). Then it is
   * taken over.
   */
  async function claimWorkspace(context: RouteContext, setup: Setup, teamId: string, agent: string): Promise<boolean> {
    const first = await setup.index.slackClaimTeam({ teamId, agent, takeFrom: null });
    if (first.ok) return true;
    const holder = first.holder;
    const holderView = await setup.channelsFor(holder).slackView(context.now);
    if (holderView.linked && holderView.teamId === teamId) {
      if (!(await isGoneForGood(context.env, holder))) {
        logInfo("slack_workspace_taken", { agent });
        return false;
      }
      // Forgotten, not revoked: Slack can hand back the same bot token when the app is added to the same workspace
      // again, so revoking the old agent's token could end the install just made for this one.
      await setup.channelsFor(holder).slackForget({ agent: holder, teamId, botUserIds: null });
      logInfo("slack_workspace_taken_over", { agent, from: holder });
    }
    return (await setup.index.slackClaimTeam({ teamId, agent, takeFrom: holder })).ok;
  }

  /**
   * The Events API. The signature is checked on the raw bytes first; a request that fails it gets 401 and nothing else
   * is read. Every verified event is answered 200 at once (Slack waits 3 seconds and sends it again otherwise), also
   * one that is dropped, so Slack does not send it again. The agent's state is read as the body stored it, for the
   * same reason; the API checks the owner's level again before it answers anything.
   */
  const slackEvents: Handler = async (context) => {
    const setup = await setupFor(context.env, deps);
    if (setup === null) {
      await context.request.body?.cancel();
      return notConfigured();
    }
    const raw = await readRawBody(context.request, MAX_EVENT_BYTES);
    if (raw === null) return refuse(413, "body_too_large");
    const headers = context.request.headers;
    const verified = await verifySlackRequest(
      setup.app.signingSecret,
      headers.get("X-Slack-Request-Timestamp"),
      headers.get("X-Slack-Signature"),
      raw,
      context.now,
    );
    if (!verified) return refuse(401, "unauthorized");
    const envelope = parseObject(raw);
    if (envelope === null) return refuse(400, "invalid_json");
    const type = field(envelope, "type");
    if (type === "url_verification") {
      const challenge = field(envelope, "challenge");
      if (typeof challenge !== "string" || challenge.length === 0 || challenge.length > MAX_CHALLENGE_CHARS) return refuse(400, "challenge_invalid");
      return json(200, { challenge });
    }
    if (type !== "event_callback") return dropped(typeof type === "string" ? type.slice(0, 32) : "unknown");
    const teamId = teamOf(envelope);
    if (teamId === null) return dropped("no_team");
    return handleEvent(context, setup, envelope, teamId);
  };

  async function handleEvent(context: RouteContext, setup: Setup, envelope: object, teamId: string): Promise<Response> {
    const event = field(envelope, "event");
    const eventType = typeof event === "object" && event !== null ? field(event, "type") : undefined;
    const agent = await setup.index.slackTeamAgent(teamId);
    if (eventType === "app_uninstalled" || eventType === "tokens_revoked") {
      if (agent !== null) await forgetWorkspace(setup, agent, teamId, eventType === "tokens_revoked" ? revokedBots(event) : null);
      return received();
    }
    const message = readMessage(envelope, teamId);
    if (message === null) return dropped("not_a_message");
    if (agent === null) return dropped("unknown_workspace");
    const entry = await findByName(context.env.DIRECTORY, agent);
    if (entry === null) {
      await setup.index.slackReleaseTeam({ teamId, agent });
      return dropped("unknown_agent", agent);
    }
    if (entry.state === "off") return droppedForGood(setup, agent, teamId);
    if (entry.state !== "active") return dropped(entry.state, agent);
    const verdict = await (await bodyOf(context.env, agent)).guard(CHANNEL_POWER, { recheck: false });
    if (!verdict.allowed) return verdict.reason === "off" ? droppedForGood(setup, agent, teamId) : dropped(verdict.reason, agent);
    const outcome = await setup.channelsFor(agent).slackAccept({ agent, ownerId: entry.userId, message, now: context.now });
    if (!outcome.accepted) return dropped(outcome.reason, agent);
    logInfo("slack_message_accepted", { agent, kind: message.kind });
    return received();
  }

  /** Slack removed the app or its token: the agent's object forgets the install, and the index the workspace. */
  async function forgetWorkspace(setup: Setup, agent: string, teamId: string, botUserIds: readonly string[] | null): Promise<void> {
    if (botUserIds !== null && botUserIds.length === 0) return;
    const { forgotten } = await setup.channelsFor(agent).slackForget({ agent, teamId, botUserIds });
    if (forgotten || botUserIds === null) await setup.index.slackReleaseTeam({ teamId, agent });
    logInfo("slack_workspace_forgotten", { agent, forgotten, reason: botUserIds === null ? "uninstalled" : "revoked" });
  }

  /** In every state but half-made: linked or not, and the workspace's name. Never the token. */
  const slackStatus: Handler = async (context) => {
    const entry = await entryFor(context);
    if (entry === null) return notFound();
    if (entry.state === "creating") return refuse(409, "not_ready");
    const setup = await setupFor(context.env, deps);
    if (setup === null) return notConfigured();
    const view = await setup.channelsFor(entry.name).slackView(context.now);
    return json(200, {
      name: entry.name,
      linked: view.linked,
      team_id: view.teamId,
      team_name: view.teamName,
      linked_at: view.linkedAt,
      pending_expires_at: view.pendingExpiresAt,
    });
  };

  /** Unlink works in every state but half-made: it only ever takes power away. */
  const slackUnlink: Handler = async (context) => {
    const entry = await entryFor(context);
    if (entry === null) return notFound();
    if (entry.state === "creating") return refuse(409, "not_ready");
    const setup = await setupFor(context.env, deps);
    if (setup === null) return notConfigured();
    const outcome = await setup.channelsFor(entry.name).slackUnlink({ agent: entry.name });
    if (outcome.teamId !== null) await setup.index.slackReleaseTeam({ teamId: outcome.teamId, agent: entry.name });
    return json(200, { name: entry.name, unlinked: outcome.unlinked, team_name: outcome.teamName, revoked: outcome.revoked });
  };

  const slackDeliver: Handler = async (context) => {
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
    if (verdict.reason !== null) return guardRefusal(verdict.reason);
    const outcome = await setup.channelsFor(entry.name).slackDeliver({ agent: entry.name, ...checked, now: context.now });
    if (outcome.ok) return json(200, { name: entry.name, sent: true, parts: 1, ts: outcome.ts });
    if (outcome.forgottenTeamId !== null) {
      await setup.index.slackReleaseTeam({ teamId: outcome.forgottenTeamId, agent: entry.name });
    }
    return deliverRefusal(outcome.reason, outcome.retryAfterMs, outcome.code);
  };

  return { slackLink, slackCallback, slackEvents, slackStatus, slackUnlink, slackDeliver };
}

/**
 * Whether `agent` is switched off for good, or has no row in the directory: it never takes a message again, and its
 * owner cannot unlink it. The body goes off before the directory says so (src/handlers.ts, setLevel), so the body's
 * stored state is asked too.
 */
async function isGoneForGood(env: Env, agent: string): Promise<boolean> {
  const entry = await findByName(env.DIRECTORY, agent);
  if (entry === null || entry.state === "off") return true;
  if (entry.state !== "active") return false;
  const verdict = await (await bodyOf(env, agent)).guard(CHANNEL_POWER, { recheck: false });
  return !verdict.allowed && verdict.reason === "off";
}

/*
 * An agent switched off for good never takes a message again, and its owner cannot unlink it any more: the API finds
 * an owner's agent through the directory's live agents only. So an event reaching such an agent revokes and forgets
 * its install, and the workspace is free again.
 */
async function droppedForGood(setup: Setup, agent: string, teamId: string): Promise<Response> {
  const outcome = await setup.channelsFor(agent).slackUnlink({ agent });
  await setup.index.slackReleaseTeam({ teamId, agent });
  if (outcome.unlinked) logInfo("slack_install_removed_off", { agent, revoked: outcome.revoked });
  return dropped("off", agent);
}

/**
 * Revokes and forgets the Slack install of an agent just switched off for good, for the body's switch-off
 * (src/handlers.ts, after markOff), so it goes at once rather than at its next event. True when an install was
 * removed; false when there was none or Slack is not set up here. Throws only when the object cannot be reached.
 */
export async function removeSlackOfOffAgent(env: Env, agent: string, deps: SlackRouteDeps = productionSlackDeps): Promise<boolean> {
  const setup = await setupFor(env, deps);
  if (setup === null) return false;
  const outcome = await setup.channelsFor(agent).slackUnlink({ agent });
  if (outcome.teamId !== null) await setup.index.slackReleaseTeam({ teamId: outcome.teamId, agent });
  return outcome.unlinked;
}

/* The bot users whose tokens a tokens_revoked event names: `tokens.bot`, a list of user ids. */
function revokedBots(event: unknown): readonly string[] {
  if (typeof event !== "object" || event === null) return [];
  const tokens = field(event, "tokens");
  const bots = typeof tokens === "object" && tokens !== null ? field(tokens, "bot") : undefined;
  return Array.isArray(bots) ? bots.filter((id): id is string => typeof id === "string" && SLACK_ID_PATTERN.test(id)) : [];
}

type CheckedDelivery = { readonly conversation: string; readonly text: string } | { readonly error: string };

/** A delivery in the one form the API sends it: the conversation as the channel event named it. */
function checkDelivery(body: object): CheckedDelivery {
  const conversation = field(body, "conversation");
  if (typeof conversation !== "string" || !CONVERSATION_PATTERN.test(conversation)) return { error: "conversation_invalid" };
  const text = field(body, "text");
  if (typeof text !== "string" || text.trim().length === 0 || text.includes("\u0000")) return { error: "text_invalid" };
  if (text.length > MAX_DELIVER_UNITS) return { error: "text_too_long" };
  const replyTo = field(body, "reply_to") ?? null;
  if (replyTo !== null && (typeof replyTo !== "string" || !SLACK_TS_PATTERN.test(replyTo))) return { error: "reply_to_invalid" };
  return { conversation, text };
}

function deliverRefusal(reason: SlackDeliverRefusal, retryAfterMs: number | null, code: string | null): Response {
  switch (reason) {
    case "not_configured":
      return notConfigured();
    case "not_linked":
      return refuse(409, "not_linked");
    case "conversation_unknown":
      return refuse(403, "conversation_unknown");
    case "text_invalid":
      return refuse(400, "text_invalid");
    case "token_unreadable":
      return refuse(503, "token_unreadable");
    case "rate_limited":
    case "slack_rate_limited": {
      const waitMs = retryAfterMs ?? 1000;
      const retryAfter = String(Math.max(1, Math.ceil(waitMs / 1000)));
      return refuse(429, reason, { retry_after_ms: waitMs, parts_sent: 0 }, { "Retry-After": retryAfter });
    }
    case "slack_refused":
      return refuse(502, "slack_refused", code === null ? {} : { code });
    case "slack_unavailable":
      return refuse(503, "slack_unavailable");
  }
}

/** The routes as the Worker serves them (wired in src/routes.ts). */
export const slackHandlers: SlackHandlers = makeSlackHandlers(productionSlackDeps);
