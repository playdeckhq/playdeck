import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHANNEL_POWER,
  EventOutbox,
  MAX_DELIVER_UNITS,
  type ChannelEvent,
  type ChannelEvents,
  type ChannelStore,
} from "../src/channels";
import { deriveChannelKeys } from "../src/channels-crypto";
import type { Handler } from "../src/handlers";
import { deliveryOf, type Delivery } from "../src/schedules";
import { BOT_SCOPES, CALLBACK_PATH, makeSlackHandlers, readMessage, removeSlackOfOffAgent, type SlackRouteDeps } from "../src/slack";
import { fetchSlackApi, readSlackReply, verifySlackRequest, type ExchangeInput, type PostInput, type SlackApi, type SlackReply } from "../src/slack-api";
import {
  CONVERSATION_KEPT_MS,
  SLACK_LIMITS_KEY,
  SLACK_MAX_SEND_WAIT_MS,
  SLACK_OUTBOX_PREFIX,
  SLACK_OUTBOX_SEQ_KEY,
  SLACK_PER_AGENT_PER_MINUTE,
  SLACK_PER_USER_PER_MINUTE,
  SLACK_SEND_GAP_MS,
  SLACK_STATE_TTL_MS,
  SLACK_TEXT_UNITS,
  SlackCore,
  SlackIndex,
  slackText,
} from "../src/slack-channel";
import { bodyStub, call, makeAgent, setLevelSource } from "./helpers";

/*
 * Slack for every agent (plan 4.10, S10): the install through OAuth v2, the Events API, status, unlink and delivery,
 * with the real directory and bodies in front, the Slack core and the workspace index over in-memory stores, and a
 * fake Slack and a fake API behind, so no test reaches either.
 */

const ORIGIN = "https://playdeck-agents.test";
const CHANNEL_SECRET = "test-channel-token-key-not-a-secret-0123456789";
const SIGNING_SECRET = "test-slack-signing-secret-not-a-real-one";
const CLIENT_ID = "1111111111.2222222222";
const CLIENT_SECRET = "test-slack-client-secret";
const TEAM = "T0TEAM0001";
const BOT_USER = "U0PLAYBOT1";
const PERSON = "U0PERSON01";
const CHANNEL = "C0CHANNEL1";
const DM = "D0DIRECT01";
const CODE = "1111111111.2222222222.abcdef0123456789";
const encoder = new TextEncoder();

function bytesOf(text: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(encoder.encode(text));
}

// ---- Fakes ----

class MemoryStore implements ChannelStore {
  readonly data = new Map<string, unknown>();
  alarm: number | null = null;

  async get(key: string): Promise<unknown> {
    return structuredClone(this.data.get(key));
  }

  async put(key: string, value: unknown): Promise<void> {
    this.data.set(key, structuredClone(value));
  }

  async delete(key: string): Promise<boolean> {
    return this.data.delete(key);
  }

  async list(prefix: string, limit: number): Promise<ReadonlyMap<string, unknown>> {
    const keys = [...this.data.keys()].filter((key) => key.startsWith(prefix)).sort();
    return new Map(keys.slice(0, limit).map((key) => [key, structuredClone(this.data.get(key))]));
  }

  async getAlarm(): Promise<number | null> {
    return this.alarm;
  }

  async setAlarm(at: number): Promise<void> {
    this.alarm = at;
  }
}

function tokenFor(teamId: string): string {
  return `xoxb-${teamId}-test-bot-token-0123456789`;
}

class FakeSlack implements SlackApi {
  readonly exchanges: ExchangeInput[] = [];
  readonly posts: { readonly token: string; readonly input: PostInput }[] = [];
  readonly revokes: string[] = [];
  /** The workspace the next exchange installs into. */
  install = { teamId: TEAM, teamName: "Ada's Lab", enterprise: false };
  /** What the next calls answer, before they go back to succeeding. */
  readonly exchangeAnswers: SlackReply[] = [];
  readonly postAnswers: SlackReply[] = [];
  readonly revokeAnswers: SlackReply[] = [];
  #ts = 1_765_000_000;

  async exchangeCode(input: ExchangeInput): Promise<SlackReply> {
    this.exchanges.push({ ...input });
    const scripted = this.exchangeAnswers.shift();
    if (scripted !== undefined) return scripted;
    return {
      ok: true,
      body: {
        ok: true,
        access_token: tokenFor(this.install.teamId),
        token_type: "bot",
        scope: BOT_SCOPES.join(","),
        bot_user_id: BOT_USER,
        app_id: "A0PLAYDECK",
        team: { id: this.install.teamId, name: this.install.teamName },
        enterprise: null,
        is_enterprise_install: this.install.enterprise,
      },
    };
  }

  async postMessage(token: string, input: PostInput): Promise<SlackReply> {
    this.posts.push({ token, input: { ...input } });
    const scripted = this.postAnswers.shift();
    if (scripted !== undefined) return scripted;
    this.#ts += 1;
    return { ok: true, body: { ok: true, channel: input.channel, ts: `${this.#ts}.000100` } };
  }

  async revoke(token: string): Promise<SlackReply> {
    this.revokes.push(token);
    return this.revokeAnswers.shift() ?? { ok: true, body: { ok: true, revoked: true } };
  }
}

class FakeApi implements ChannelEvents {
  readonly sent: ChannelEvent[] = [];
  readonly statuses: number[] = [];

  async send(event: ChannelEvent): Promise<Delivery> {
    this.sent.push(structuredClone(event));
    return deliveryOf(this.statuses.shift() ?? 202);
  }
}

class FakeClock {
  now = Date.now();
  /** Whether a sleep moves the clock on; off, deliveries pile up as if they all arrived at once. */
  advance = true;
  readonly sleeps: number[] = [];

  async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    if (this.advance) this.now += ms;
  }
}

// ---- The rig: the routes over a core per agent and one index, as AgentChannels is one object each ----

class Rig {
  readonly clock = new FakeClock();
  readonly slack = new FakeSlack();
  readonly api = new FakeApi();
  readonly stores = new Map<string, MemoryStore>();
  readonly cores = new Map<string, SlackCore>();
  readonly outboxes = new Map<string, EventOutbox>();
  readonly indexStore = new MemoryStore();
  readonly index = new SlackIndex(this.indexStore);
  configured = true;
  readonly deps: SlackRouteDeps = {
    channelsFor: (_env, agent) => (this.configured ? this.core(agent) : null),
    index: () => (this.configured ? this.index : null),
    keys: () => (this.configured ? deriveChannelKeys(CHANNEL_SECRET) : Promise.resolve(null)),
    app: () => (this.configured ? { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, signingSecret: SIGNING_SECRET } : null),
    slack: this.slack,
  };
  readonly handlers = makeSlackHandlers(this.deps);

  core(agent: string): SlackCore {
    const known = this.cores.get(agent);
    if (known !== undefined) return known;
    const store = new MemoryStore();
    const clock = { now: () => this.clock.now, sleep: (ms: number) => this.clock.sleep(ms) };
    const outbox = new EventOutbox({
      store,
      channel: "slack",
      prefix: SLACK_OUTBOX_PREFIX,
      seqKey: SLACK_OUTBOX_SEQ_KEY,
      events: this.api,
      mayReceive: async (name) => (await (await bodyStub(name)).guard(CHANNEL_POWER, { recheck: false })).allowed,
      clock,
      limits: { key: SLACK_LIMITS_KEY, perMinute: SLACK_PER_AGENT_PER_MINUTE, perSenderPerMinute: SLACK_PER_USER_PER_MINUTE },
    });
    const core = new SlackCore({ store, slack: this.slack, outbox, keys: () => deriveChannelKeys(CHANNEL_SECRET), clock });
    this.stores.set(agent, store);
    this.cores.set(agent, core);
    this.outboxes.set(agent, outbox);
    return core;
  }

  store(agent: string): MemoryStore {
    const store = this.stores.get(agent);
    if (store === undefined) throw new Error(`no store for ${agent}`);
    return store;
  }

  drain(agent: string): Promise<number | null> {
    const outbox = this.outboxes.get(agent);
    if (outbox === undefined) throw new Error(`no outbox for ${agent}`);
    return outbox.drain();
  }
}

let rig: Rig;

beforeEach(() => {
  rig = new Rig();
  for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---- Requests ----

interface RouteOptions {
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly params?: Readonly<Record<string, string>>;
  readonly origin?: string | undefined;
}

async function route(handler: Handler, method: string, path: string, options: RouteOptions = {}): Promise<Response> {
  const headers = new Headers(options.headers);
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) {
    headers.set("Content-Type", "application/json");
    init.body = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
  }
  const request = new Request(`${options.origin ?? ORIGIN}${path}`, init);
  return handler({ request, env, params: options.params ?? {}, now: rig.clock.now });
}

async function jsonOf(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new Error("expected a JSON object");
  return Object.fromEntries(Object.entries(body));
}

function startLink(agent: string, origin?: string): Promise<Response> {
  return route(rig.handlers.slackLink, "POST", `/internal/agents/${agent}/slack/link`, { params: { name: agent }, origin });
}

function status(agent: string): Promise<Response> {
  return route(rig.handlers.slackStatus, "GET", `/internal/agents/${agent}/slack`, { params: { name: agent } });
}

function unlink(agent: string): Promise<Response> {
  return route(rig.handlers.slackUnlink, "DELETE", `/internal/agents/${agent}/slack`, { params: { name: agent } });
}

function callback(query: Readonly<Record<string, string>>): Promise<Response> {
  return route(rig.handlers.slackCallback, "GET", `${CALLBACK_PATH}?${new URLSearchParams(query).toString()}`);
}

function deliver(agent: string, body: unknown): Promise<Response> {
  return route(rig.handlers.slackDeliver, "POST", `/internal/agents/${agent}/slack/deliver`, { params: { name: agent }, body });
}

async function stateOf(response: Response): Promise<string> {
  const link = String((await jsonOf(response))["link"]);
  return new URL(link).searchParams.get("state") ?? "";
}

interface Linked {
  readonly name: string;
  readonly userId: string;
  readonly token: string;
}

/** An active agent at verified whose owner added the app to `teamId`. */
async function linkedAgent(teamId = TEAM, teamName = "Ada's Lab"): Promise<Linked> {
  const { name, userId } = await makeAgent("verified");
  rig.slack.install = { teamId, teamName, enterprise: false };
  const state = await stateOf(await startLink(name));
  const page = await callback({ code: CODE, state });
  expect(page.status).toBe(200);
  return { name, userId, token: tokenFor(teamId) };
}

interface SignOptions {
  readonly timestamp?: number;
  readonly signature?: string;
  readonly sentBody?: string;
}

async function hmacHex(text: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", bytesOf(SIGNING_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, bytesOf(text));
  return [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function postEvent(envelope: unknown, options: SignOptions = {}): Promise<Response> {
  const raw = typeof envelope === "string" ? envelope : JSON.stringify(envelope);
  const timestamp = String(options.timestamp ?? Math.floor(rig.clock.now / 1000));
  const signature = options.signature ?? `v0=${await hmacHex(`v0:${timestamp}:${raw}`)}`;
  return route(rig.handlers.slackEvents, "POST", "/slack/events", {
    body: options.sentBody ?? raw,
    headers: { "X-Slack-Request-Timestamp": timestamp, "X-Slack-Signature": signature },
  });
}

let nextTs = 1_765_100_000;
let nextEvent = 1;

interface MessageShape {
  readonly kind?: "mention" | "direct" | "channel";
  readonly team?: string;
  readonly user?: string;
  readonly text?: string;
  readonly ts?: string;
  readonly threadTs?: string;
  readonly eventId?: string;
  readonly extra?: Readonly<Record<string, unknown>>;
}

interface Envelope {
  readonly ts: string;
  readonly eventId: string;
  readonly body: Record<string, unknown>;
}

function envelopeOf(shape: MessageShape = {}): Envelope {
  nextTs += 1;
  nextEvent += 1;
  const ts = shape.ts ?? `${nextTs}.000200`;
  const eventId = shape.eventId ?? `Ev0TEST${String(nextEvent).padStart(6, "0")}`;
  const team = shape.team ?? TEAM;
  const kind = shape.kind ?? "mention";
  const event: Record<string, unknown> =
    kind === "mention"
      ? { type: "app_mention", channel: CHANNEL, text: shape.text ?? `<@${BOT_USER}> what do you do?` }
      : { type: "message", channel_type: kind === "direct" ? "im" : "channel", channel: kind === "direct" ? DM : CHANNEL, text: shape.text ?? "what do you do?" };
  Object.assign(event, { user: shape.user ?? PERSON, ts, event_ts: ts }, shape.extra ?? {});
  if (shape.threadTs !== undefined) event["thread_ts"] = shape.threadTs;
  return {
    ts,
    eventId,
    body: {
      token: "unused-verification-token",
      team_id: team,
      api_app_id: "A0PLAYDECK",
      type: "event_callback",
      event_id: eventId,
      event_time: Math.floor(rig.clock.now / 1000),
      authorizations: [{ enterprise_id: null, team_id: team, user_id: BOT_USER, is_bot: true }],
      event,
    },
  };
}

async function message(shape: MessageShape = {}): Promise<Envelope> {
  const made = envelopeOf(shape);
  const response = await postEvent(made.body);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("");
  return made;
}

// ---- Linking ----

describe("adding the app to a workspace", () => {
  it("gives the owner a single-use authorize link for the three bot scopes", async () => {
    const { name } = await makeAgent("verified");
    const response = await startLink(name);
    expect(response.status).toBe(200);
    const body = await jsonOf(response);
    expect(body["name"]).toBe(name);
    expect(body["expires_at"]).toBe(rig.clock.now + SLACK_STATE_TTL_MS);
    const link = new URL(String(body["link"]));
    expect(`${link.origin}${link.pathname}`).toBe("https://slack.com/oauth/v2/authorize");
    expect(link.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(link.searchParams.get("scope")).toBe("app_mentions:read,im:history,chat:write");
    expect(link.searchParams.get("user_scope")).toBeNull();
    expect(link.searchParams.get("redirect_uri")).toBe(`${ORIGIN}${CALLBACK_PATH}`);
    const state = link.searchParams.get("state") ?? "";
    expect(state).toMatch(new RegExp(`^${name}\\.[A-Za-z0-9_-]{43}$`));
    // Only a digest of the state's secret is kept.
    expect(JSON.stringify([...rig.store(name).data])).not.toContain(state.slice(name.length + 1));
    expect(await jsonOf(await status(name))).toMatchObject({ linked: false, pending_expires_at: rig.clock.now + SLACK_STATE_TTL_MS });
  });

  it("finishes the install: seals the bot token, maps the workspace, and shows the owner a plain page", async () => {
    const { name, token } = await linkedAgent();
    expect(rig.slack.exchanges).toEqual([{ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, code: CODE, redirectUri: `${ORIGIN}${CALLBACK_PATH}` }]);
    expect(await jsonOf(await status(name))).toEqual({
      name,
      linked: true,
      team_id: TEAM,
      team_name: "Ada's Lab",
      linked_at: rig.clock.now,
      pending_expires_at: null,
    });
    expect(JSON.stringify([...rig.store(name).data])).not.toContain(token);
    expect(await rig.index.slackTeamAgent(TEAM)).toBe(name);
  });

  it("answers the browser with plain text that runs nothing and sends no referrer", async () => {
    const { name } = await makeAgent("verified");
    const page = await callback({ code: CODE, state: await stateOf(await startLink(name)) });
    expect(page.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(page.headers.get("Content-Security-Policy")).toBe("default-src 'none'");
    expect(page.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(page.headers.get("Cache-Control")).toBe("no-store");
    const text = await page.text();
    expect(text).toContain(name);
    expect(text).toContain("Ada's Lab");
    expect(text).not.toContain(CODE);
  });

  it("takes each state once, only before it runs out, and only with its own secret", async () => {
    const { name } = await makeAgent("verified");
    const state = await stateOf(await startLink(name));
    const wrong = `${name}.${"A".repeat(43)}`;
    for (const bad of [wrong, "not-a-state", `${name}.short`, `Other.${"A".repeat(43)}`]) {
      const page = await callback({ code: CODE, state: bad });
      expect(page.status).toBe(400);
      expect(await page.text()).toBe("This link is not valid any more. Start again from your agent's Channels page.");
    }
    expect((await callback({ code: CODE, state })).status).toBe(200);
    expect((await callback({ code: CODE, state })).status).toBe(400);
    expect(rig.slack.exchanges).toHaveLength(1);

    const later = await makeAgent("verified");
    const expiring = await stateOf(await startLink(later.name));
    rig.clock.now += SLACK_STATE_TTL_MS;
    expect((await callback({ code: CODE, state: expiring })).status).toBe(400);
    expect(rig.slack.exchanges).toHaveLength(1);
  });

  it("keeps nothing when the owner cancels, Slack refuses the code, or the install is for a whole organization", async () => {
    const { name } = await makeAgent("verified");
    const cancelled = await callback({ error: "access_denied", state: await stateOf(await startLink(name)) });
    expect(cancelled.status).toBe(200);
    expect(await cancelled.text()).toBe("Nothing was added to Slack. You can close this tab.");

    rig.slack.exchangeAnswers.push({ ok: false, kind: "refused", status: 200, error: "invalid_code", retryAfterMs: null });
    expect((await callback({ code: CODE, state: await stateOf(await startLink(name)) })).status).toBe(502);

    rig.slack.install = { teamId: "", teamName: "", enterprise: true };
    expect((await callback({ code: CODE, state: await stateOf(await startLink(name)) })).status).toBe(409);
    expect(rig.slack.revokes).toEqual([tokenFor("")]);
    expect(await jsonOf(await status(name))).toMatchObject({ linked: false });
    expect(rig.indexStore.data.size).toBe(0);
  });

  it("leaves a workspace with the agent that has it, unless that agent has let it go", async () => {
    const first = await linkedAgent();
    const second = await makeAgent("verified");
    const taken = await callback({ code: CODE, state: await stateOf(await startLink(second.name)) });
    expect(taken.status).toBe(409);
    expect(await taken.text()).toBe("That Slack workspace already belongs to another agent, so nothing changed.");
    expect(rig.slack.revokes).toEqual([]);
    expect(await jsonOf(await status(second.name))).toMatchObject({ linked: false });
    expect(await rig.index.slackTeamAgent(TEAM)).toBe(first.name);

    // The first agent's install went without the index hearing of it.
    rig.store(first.name).data.delete("slack:install");
    expect((await callback({ code: CODE, state: await stateOf(await startLink(second.name)) })).status).toBe(200);
    expect(await rig.index.slackTeamAgent(TEAM)).toBe(second.name);
  });

  it("takes a workspace over from an agent gone for good, forgetting its install without revoking the token", async () => {
    const first = await linkedAgent();
    const second = await makeAgent("verified");
    // Stopped is not gone: the workspace stays with it.
    await call("POST", `/internal/agents/${first.name}/stop`);
    expect((await callback({ code: CODE, state: await stateOf(await startLink(second.name)) })).status).toBe(409);
    expect(await rig.index.slackTeamAgent(TEAM)).toBe(first.name);

    // Off for good, with its install still kept: nothing removed it at the switch-off.
    await call("POST", `/internal/agents/${first.name}/level`, { body: { level: "off" } });
    expect((await callback({ code: CODE, state: await stateOf(await startLink(second.name)) })).status).toBe(200);
    expect(rig.store(first.name).data.has("slack:install")).toBe(false);
    expect(await rig.index.slackTeamAgent(TEAM)).toBe(second.name);
    expect(await jsonOf(await status(second.name))).toMatchObject({ linked: true, team_id: TEAM });

    // The body went off but the directory's write did not land: off all the same.
    const third = await linkedAgent("T0TEAM0005");
    await (await bodyStub(third.name)).setLevel("off", rig.clock.now);
    const fourth = await makeAgent("verified");
    expect((await callback({ code: CODE, state: await stateOf(await startLink(fourth.name)) })).status).toBe(200);
    expect(await rig.index.slackTeamAgent("T0TEAM0005")).toBe(fourth.name);

    // An agent the directory has no row for.
    const ghost = "agent-without-a-row";
    await rig.index.slackClaimTeam({ teamId: "T0TEAM0006", agent: ghost, takeFrom: null });
    await rig.core(ghost).slackSaveInstall({
      agent: ghost,
      teamId: "T0TEAM0006",
      teamName: "Lab Six",
      botUserId: BOT_USER,
      appId: "A0PLAYDECK",
      token: tokenFor("T0TEAM0006"),
      now: rig.clock.now,
    });
    const fifth = await makeAgent("verified");
    rig.slack.install = { teamId: "T0TEAM0006", teamName: "Lab Six", enterprise: false };
    expect((await callback({ code: CODE, state: await stateOf(await startLink(fifth.name)) })).status).toBe(200);
    expect(await rig.index.slackTeamAgent("T0TEAM0006")).toBe(fifth.name);
    expect(rig.store(ghost).data.has("slack:install")).toBe(false);

    // Slack may have handed each new agent the old one's token; none was revoked.
    expect(rig.slack.revokes).toEqual([]);
  });

  it("refuses a link that is not HTTPS, a second install, and one for a stopped, off, below verified or unknown agent", async () => {
    const linked = await linkedAgent();
    expect((await startLink(linked.name)).status).toBe(409);
    const { name } = await makeAgent("verified");
    const plain = await startLink(name, "http://playdeck-agents.test");
    expect(plain.status).toBe(400);
    expect(await jsonOf(plain)).toEqual({ error: "origin_not_https" });
    await setLevelSource(name, { ok: true, level: "visitor" });
    await call("POST", `/internal/agents/${name}/level`, { body: { level: "visitor" } });
    expect((await startLink(name)).status).toBe(403);
    await call("POST", `/internal/agents/${name}/level`, { body: { level: "verified" } });
    await setLevelSource(name, { ok: true, level: "verified" });
    await call("POST", `/internal/agents/${name}/stop`);
    expect((await startLink(name)).status).toBe(423);
    await call("POST", `/internal/agents/${name}/level`, { body: { level: "off" } });
    expect((await startLink(name)).status).toBe(410);
    expect((await startLink("nobody-has-this-name")).status).toBe(404);
    rig.configured = false;
    const other = await makeAgent("verified");
    expect((await startLink(other.name)).status).toBe(503);
    expect((await callback({ code: CODE, state: "x" })).status).toBe(503);
  });

  it("fails closed on the real Worker, which has no Slack secrets", async () => {
    const { name } = await makeAgent("verified");
    const events = await call("POST", "/slack/events", { key: null, body: { type: "url_verification", challenge: "c" } });
    expect(events.status).toBe(503);
    const page = await call("GET", `${CALLBACK_PATH}?code=${CODE}&state=x`, { key: null });
    expect(page.status).toBe(503);
    expect(await page.text()).toBe("Slack is not switched on here yet.");
    expect((await call("GET", `/internal/agents/${name}/slack`)).status).toBe(503);
    expect((await call("POST", `/internal/agents/${name}/slack/link`, { key: null })).status).toBe(401);
  });
});

// ---- Events ----

describe("the Events API", () => {
  it("answers Slack's url_verification after checking its signature", async () => {
    const response = await postEvent({ token: "unused", challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P", type: "url_verification" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P" });
  });

  it("refuses with 401, before reading anything, a missing, wrong or stale signature and a changed body", async () => {
    const body = JSON.stringify({ type: "url_verification", challenge: "c" });
    const now = Math.floor(rig.clock.now / 1000);
    const cases = [
      await route(rig.handlers.slackEvents, "POST", "/slack/events", { body }),
      await postEvent(body, { signature: `v0=${"0".repeat(64)}` }),
      await postEvent(body, { signature: "v1=abc" }),
      await postEvent(body, { timestamp: now - 301 }),
      await postEvent(body, { timestamp: now + 301 }),
      await postEvent(body, { sentBody: body.replace('"c"', '"d"') }),
    ];
    for (const response of cases) {
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
    }
    const raw = bytesOf(body);
    const signature = `v0=${await hmacHex(`v0:${now}:${body}`)}`;
    expect(await verifySlackRequest(SIGNING_SECRET, String(now), signature, raw, rig.clock.now)).toBe(true);
    expect(await verifySlackRequest("another-secret", String(now), signature, raw, rig.clock.now)).toBe(false);
  });

  it("refuses an oversized body unread, and answers 503 while Slack is not set up", async () => {
    expect((await postEvent("x".repeat(256 * 1024 + 1))).status).toBe(413);
    rig.configured = false;
    expect((await postEvent({ type: "url_verification", challenge: "c" })).status).toBe(503);
  });

  it("hands a mention to the API as a stranger's channel event, without the mention, threaded on the message", async () => {
    const linked = await linkedAgent();
    const made = await message({ text: `<@${BOT_USER}>   what do you do?` });
    await rig.drain(linked.name);
    expect(rig.api.sent).toEqual([
      {
        user_id: linked.userId,
        name: linked.name,
        channel: "slack",
        conversation: `${CHANNEL}:${made.ts}`,
        message_id: made.ts,
        sender_id: PERSON,
        sender_name: PERSON,
        sender_is_bot: false,
        text: "what do you do?",
      },
    ]);
  });

  it("keeps a reply in its thread, takes direct messages, and uses a name only when the event carries one", async () => {
    const linked = await linkedAgent();
    const parent = "1765000000.000100";
    const threaded = await message({ threadTs: parent });
    const direct = await message({ kind: "direct", extra: { user_profile: { display_name: "Ada​", real_name: "Ada Lovelace" } } });
    await rig.drain(linked.name);
    expect(rig.api.sent.map((event) => [event.conversation, event.message_id, event.sender_name])).toEqual([
      [`${CHANNEL}:${parent}`, threaded.ts, PERSON],
      [`${DM}:${direct.ts}`, direct.ts, "Ada"],
    ]);
  });

  it("acknowledges and drops everything that is not a person's own new message to the app", async () => {
    const linked = await linkedAgent();
    await message({ extra: { bot_id: "B0OTHERBOT" } });
    await message({ kind: "direct", extra: { subtype: "message_changed" } });
    await message({ kind: "direct", extra: { subtype: "bot_message" } });
    await message({ kind: "channel" });
    await message({ user: BOT_USER });
    await message({ text: `<@${BOT_USER}>` });
    await message({ team: "T0NOBODY01" });
    await message({ user: "not an id" });
    const once = await message();
    // Slack sends an event again when it thinks the first try failed.
    const repeat = await postEvent(once.body);
    expect(repeat.status).toBe(200);
    await rig.drain(linked.name);
    expect(rig.api.sent.map((event) => event.message_id)).toEqual([once.ts]);
  });

  it("drops messages while the agent is stopped or below verified", async () => {
    const linked = await linkedAgent();
    await call("POST", `/internal/agents/${linked.name}/stop`);
    await message();
    await call("POST", `/internal/agents/${linked.name}/resume`);
    await call("POST", `/internal/agents/${linked.name}/level`, { body: { level: "visitor" } });
    await message();
    await rig.drain(linked.name);
    expect(rig.api.sent).toHaveLength(0);
    expect(await jsonOf(await status(linked.name))).toMatchObject({ linked: true });
  });

  it("takes five messages a minute from one person and thirty from everyone", async () => {
    const linked = await linkedAgent();
    const people = Array.from({ length: SLACK_PER_AGENT_PER_MINUTE / SLACK_PER_USER_PER_MINUTE + 1 }, (_, index) => `U0PEOPLE${String(index).padStart(2, "0")}`);
    for (const person of people) {
      for (let index = 0; index <= SLACK_PER_USER_PER_MINUTE; index += 1) await message({ user: person });
    }
    await rig.drain(linked.name);
    expect(rig.api.sent).toHaveLength(SLACK_PER_AGENT_PER_MINUTE);
    expect(new Set(rig.api.sent.map((event) => event.sender_id)).size).toBe(SLACK_PER_AGENT_PER_MINUTE / SLACK_PER_USER_PER_MINUTE);
    rig.clock.now += 61_000;
    await message({ user: people.at(-1) ?? PERSON });
    await rig.drain(linked.name);
    expect(rig.api.sent).toHaveLength(SLACK_PER_AGENT_PER_MINUTE + 1);
  });

  it("forgets the install when Slack says the app was removed or its token revoked", async () => {
    const removed = await linkedAgent();
    const uninstall = envelopeOf();
    expect((await postEvent({ ...uninstall.body, event: { type: "app_uninstalled" } })).status).toBe(200);
    expect(await jsonOf(await status(removed.name))).toMatchObject({ linked: false });
    expect(await rig.index.slackTeamAgent(TEAM)).toBeNull();

    const revoked = await linkedAgent("T0TEAM0002");
    const otherBot = envelopeOf({ team: "T0TEAM0002" });
    await postEvent({ ...otherBot.body, event: { type: "tokens_revoked", tokens: { oauth: ["U0SOMEONE1"], bot: ["U0OTHERBOT"] } } });
    expect(await jsonOf(await status(revoked.name))).toMatchObject({ linked: true });
    const ours = envelopeOf({ team: "T0TEAM0002" });
    await postEvent({ ...ours.body, event: { type: "tokens_revoked", tokens: { bot: [BOT_USER] } } });
    expect(await jsonOf(await status(revoked.name))).toMatchObject({ linked: false });
    expect(await rig.index.slackTeamAgent("T0TEAM0002")).toBeNull();
    expect(rig.slack.revokes).toEqual([]);
  });

  it("revokes and forgets an off agent's install at its next event, and from the body's switch-off", async () => {
    const first = await linkedAgent();
    await call("POST", `/internal/agents/${first.name}/level`, { body: { level: "off" } });
    await message();
    expect(rig.slack.revokes).toEqual([first.token]);
    expect(rig.store(first.name).data.has("slack:install")).toBe(false);
    expect(await rig.index.slackTeamAgent(TEAM)).toBeNull();
    await rig.drain(first.name);
    expect(rig.api.sent).toHaveLength(0);

    const second = await linkedAgent("T0TEAM0003");
    await call("POST", `/internal/agents/${second.name}/level`, { body: { level: "off" } });
    expect(await removeSlackOfOffAgent(env, second.name, rig.deps)).toBe(true);
    expect(rig.slack.revokes).toEqual([first.token, second.token]);
    expect(await rig.index.slackTeamAgent("T0TEAM0003")).toBeNull();
    expect(await removeSlackOfOffAgent(env, second.name, rig.deps)).toBe(false);
    rig.configured = false;
    expect(await removeSlackOfOffAgent(env, second.name, rig.deps)).toBe(false);
  });

  it("reads only what a message event carries", () => {
    const made = envelopeOf({ kind: "direct" });
    expect(readMessage(made.body, TEAM)?.kind).toBe("direct");
    expect(readMessage({ ...made.body, event_id: "Ev/../x" }, TEAM)).toBeNull();
    expect(readMessage({ ...made.body, event: { ...(made.body["event"] as object), ts: "1.2.3" } }, TEAM)).toBeNull();
  });
});

// ---- Delivering an answer ----

describe("delivering an answer", () => {
  it("posts in the thread of the message, with every mention written out as plain text", async () => {
    const linked = await linkedAgent();
    const made = await message();
    const response = await deliver(linked.name, { conversation: `${CHANNEL}:${made.ts}`, text: "Hi <@U0OTHER001> & <!channel>", reply_to: made.ts });
    expect(response.status).toBe(200);
    expect(await jsonOf(response)).toMatchObject({ name: linked.name, sent: true, parts: 1 });
    expect(rig.slack.posts).toEqual([
      { token: linked.token, input: { channel: CHANNEL, text: "Hi &lt;@U0OTHER001&gt; &amp; &lt;!channel&gt;", threadTs: made.ts } },
    ]);
  });

  it("answers a direct message in place, and a threaded one in its thread", async () => {
    const linked = await linkedAgent();
    const plain = await message({ kind: "direct" });
    const parent = "1765000000.000300";
    await message({ kind: "direct", threadTs: parent });
    expect((await deliver(linked.name, { conversation: `${DM}:${plain.ts}`, text: "One" })).status).toBe(200);
    expect((await deliver(linked.name, { conversation: `${DM}:${parent}`, text: "Two" })).status).toBe(200);
    expect(rig.slack.posts.map((post) => post.input.threadTs)).toEqual([null, parent]);
  });

  it("posts only where someone wrote in the last day, so the API's key cannot make the bot write anywhere else", async () => {
    const linked = await linkedAgent();
    const made = await message();
    const elsewhere = await deliver(linked.name, { conversation: `C0ELSEWHERE:${made.ts}`, text: "Hi" });
    expect(elsewhere.status).toBe(403);
    expect(await jsonOf(elsewhere)).toEqual({ error: "conversation_unknown" });
    rig.clock.now += CONVERSATION_KEPT_MS + 1;
    expect((await deliver(linked.name, { conversation: `${CHANNEL}:${made.ts}`, text: "Hi" })).status).toBe(403);
    expect(rig.slack.posts).toHaveLength(0);
  });

  it("posts one message a second, and asks the API to come back when the queue is too long", async () => {
    const linked = await linkedAgent();
    const made = await message();
    const conversation = `${CHANNEL}:${made.ts}`;
    expect((await deliver(linked.name, { conversation, text: "One" })).status).toBe(200);
    expect((await deliver(linked.name, { conversation, text: "Two" })).status).toBe(200);
    expect(rig.clock.sleeps).toEqual([SLACK_SEND_GAP_MS]);
    rig.clock.advance = false;
    let refused: Response | null = null;
    for (let index = 0; index < SLACK_MAX_SEND_WAIT_MS / SLACK_SEND_GAP_MS + 2 && refused === null; index += 1) {
      const response = await deliver(linked.name, { conversation, text: `More ${index}` });
      if (response.status !== 200) refused = response;
    }
    if (refused === null) throw new Error("no delivery was refused");
    expect(refused.status).toBe(429);
    expect(await jsonOf(refused)).toMatchObject({ error: "rate_limited" });
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(SLACK_MAX_SEND_WAIT_MS / 1000);
  });

  it("reads Slack's refusals: a gone token unlinks, a rate limit says when, anything else is a 502 or 503", async () => {
    const linked = await linkedAgent();
    const made = await message();
    const conversation = `${CHANNEL}:${made.ts}`;
    rig.slack.postAnswers.push({ ok: false, kind: "refused", status: 429, error: "ratelimited", retryAfterMs: 30_000 });
    const limited = await deliver(linked.name, { conversation, text: "Hi" });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("30");
    expect(await jsonOf(limited)).toEqual({ error: "slack_rate_limited", retry_after_ms: 30_000, parts_sent: 0 });
    rig.slack.postAnswers.push({ ok: false, kind: "refused", status: 200, error: "not_in_channel", retryAfterMs: null });
    const refused = await deliver(linked.name, { conversation, text: "Hi" });
    expect(refused.status).toBe(502);
    expect(await jsonOf(refused)).toEqual({ error: "slack_refused", code: "not_in_channel" });
    rig.slack.postAnswers.push({ ok: false, kind: "unavailable", reason: "timeout" });
    expect((await deliver(linked.name, { conversation, text: "Hi" })).status).toBe(503);
    rig.slack.postAnswers.push({ ok: false, kind: "refused", status: 200, error: "invalid_auth", retryAfterMs: null });
    const gone = await deliver(linked.name, { conversation, text: "Hi" });
    expect(gone.status).toBe(409);
    expect(await jsonOf(gone)).toEqual({ error: "not_linked" });
    expect(await jsonOf(await status(linked.name))).toMatchObject({ linked: false });
    expect(await rig.index.slackTeamAgent(TEAM)).toBeNull();
  });

  it("refuses a delivery it would not send, and one for an agent that is stopped, off, below verified or not linked", async () => {
    const linked = await linkedAgent();
    const made = await message();
    const conversation = `${CHANNEL}:${made.ts}`;
    for (const [body, error] of [
      [{ conversation: "C0CHANNEL1", text: "Hi" }, "conversation_invalid"],
      [{ conversation: `${CHANNEL}:${made.ts}:x`, text: "Hi" }, "conversation_invalid"],
      [{ conversation, text: " " }, "text_invalid"],
      [{ conversation, text: "a".repeat(MAX_DELIVER_UNITS + 1) }, "text_too_long"],
      [{ conversation, text: "Hi", reply_to: "42" }, "reply_to_invalid"],
    ] as const) {
      const response = await deliver(linked.name, body);
      expect(response.status).toBe(400);
      expect(await jsonOf(response)).toEqual({ error });
    }
    await setLevelSource(linked.name, { ok: true, level: "visitor" });
    await call("POST", `/internal/agents/${linked.name}/level`, { body: { level: "visitor" } });
    expect((await deliver(linked.name, { conversation, text: "Hi" })).status).toBe(403);
    await call("POST", `/internal/agents/${linked.name}/level`, { body: { level: "verified" } });
    await setLevelSource(linked.name, { ok: true, level: "verified" });
    await call("POST", `/internal/agents/${linked.name}/stop`);
    expect((await deliver(linked.name, { conversation, text: "Hi" })).status).toBe(423);
    await call("POST", `/internal/agents/${linked.name}/level`, { body: { level: "off" } });
    expect((await deliver(linked.name, { conversation, text: "Hi" })).status).toBe(410);
    const fresh = await makeAgent("verified");
    expect((await deliver(fresh.name, { conversation, text: "Hi" })).status).toBe(409);
    expect(rig.slack.posts).toHaveLength(0);
  });

  it("writes an answer the way Slack must receive it", () => {
    expect(slackText("  a < b && c > d  ")).toBe("a &lt; b &amp;&amp; c &gt; d");
    const long = slackText("x".repeat(SLACK_TEXT_UNITS + 10));
    expect(long.length).toBe(SLACK_TEXT_UNITS);
    expect(long.endsWith("…")).toBe(true);
  });
});

// ---- Status and unlink ----

describe("status and unlink", () => {
  it("unlinks: revokes the token, forgets it and the workspace, and later events are dropped", async () => {
    const linked = await linkedAgent();
    await message();
    const response = await unlink(linked.name);
    expect(await jsonOf(response)).toEqual({ name: linked.name, unlinked: true, team_name: "Ada's Lab", revoked: true });
    expect(rig.slack.revokes).toEqual([linked.token]);
    expect([...rig.store(linked.name).data.keys()].filter((key) => key.startsWith("slack:") || key.startsWith(SLACK_OUTBOX_PREFIX))).toEqual([]);
    expect(await rig.index.slackTeamAgent(TEAM)).toBeNull();
    await message();
    await rig.drain(linked.name);
    expect(rig.api.sent).toHaveLength(0);
    expect(await jsonOf(await unlink(linked.name))).toEqual({ name: linked.name, unlinked: false, team_name: null, revoked: false });
  });

  it("forgets the token even when Slack cannot be reached to revoke it", async () => {
    const linked = await linkedAgent();
    rig.slack.revokeAnswers.push({ ok: false, kind: "unavailable", reason: "network" });
    expect(await jsonOf(await unlink(linked.name))).toMatchObject({ unlinked: true, revoked: false });
    expect(await jsonOf(await status(linked.name))).toMatchObject({ linked: false });
  });

  it("answers status for unknown agents and while Slack is not set up as the other routes do", async () => {
    expect((await status("nobody-has-this-name")).status).toBe(404);
    const { name } = await makeAgent("verified");
    rig.configured = false;
    expect((await status(name)).status).toBe(503);
    expect((await unlink(name)).status).toBe(503);
  });
});

// ---- The calls to Slack, with fetch stood in for ----

describe("the calls to Slack", () => {
  it("exchanges the code with the client's credentials, and posts without previews", async () => {
    const fetched: Request[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      fetched.push(new Request(input, init));
      return Response.json({ ok: true, ts: "1765000000.000100" });
    });
    await fetchSlackApi.exchangeCode({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, code: CODE, redirectUri: `${ORIGIN}${CALLBACK_PATH}` });
    const [exchange, post] = [fetched[0], undefined];
    if (exchange === undefined || post !== undefined) throw new Error("expected one call");
    expect(exchange.url).toBe("https://slack.com/api/oauth.v2.access");
    expect(exchange.headers.get("Authorization")).toBe(`Basic ${btoa(`${CLIENT_ID}:${CLIENT_SECRET}`)}`);
    expect(Object.fromEntries(new URLSearchParams(await exchange.text()))).toEqual({ code: CODE, redirect_uri: `${ORIGIN}${CALLBACK_PATH}` });

    await fetchSlackApi.postMessage(tokenFor(TEAM), { channel: CHANNEL, text: "Hi", threadTs: "1765000000.000100" });
    const sent = fetched[1];
    if (sent === undefined) throw new Error("nothing was posted");
    expect(sent.url).toBe("https://slack.com/api/chat.postMessage");
    expect(sent.headers.get("Authorization")).toBe(`Bearer ${tokenFor(TEAM)}`);
    expect(await sent.json()).toEqual({ channel: CHANNEL, text: "Hi", unfurl_links: false, unfurl_media: false, thread_ts: "1765000000.000100" });
    expect(await fetchSlackApi.postMessage("not-a-token", { channel: CHANNEL, text: "Hi", threadTs: null })).toEqual({
      ok: false,
      kind: "unavailable",
      reason: "input_invalid",
    });
    expect(fetched).toHaveLength(2);
  });

  it("reads Slack's answers: ok false is a refusal, a 429 says when", async () => {
    expect(await readSlackReply(Response.json({ ok: false, error: "channel_not_found" }))).toEqual({
      ok: false,
      kind: "refused",
      status: 200,
      error: "channel_not_found",
      retryAfterMs: null,
    });
    expect(await readSlackReply(Response.json({ ok: false, error: "ratelimited" }, { status: 429, headers: { "Retry-After": "3" } }))).toEqual({
      ok: false,
      kind: "refused",
      status: 429,
      error: "ratelimited",
      retryAfterMs: 3_000,
    });
  });
});
