import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BOT_DEPTH_RESET_MS,
  CHANNEL_POWER,
  ChannelCore,
  INBOUND_PER_MINUTE,
  LINK_TTL_MS,
  MAX_BOT_DEPTH,
  MAX_DELIVER_UNITS,
  MAX_SEND_WAIT_MS,
  ManagerIndex,
  OUTBOX_RETRY_DELAYS_MS,
  SEND_GAP_MS,
  type ChannelEvent,
  type ChannelEvents,
  type ChannelStore,
} from "../src/channels";
import {
  deriveChannelKeys,
  openToken,
  randomSecret,
  sealToken,
  secretDigest,
  secretMatches,
  tokenContext,
} from "../src/channels-crypto";
import type { Handler } from "../src/handlers";
import { POWERS } from "../src/levels";
import { deliveryOf, type Delivery } from "../src/schedules";
import {
  MANAGER_WEBHOOK_PATH,
  SECRET_HEADER,
  makeTelegramHandlers,
  readManagedBot,
  readUpdate,
  removeBotOfOffAgent,
  type TelegramRouteDeps,
} from "../src/telegram";
import { readReply, type TelegramApi, type TelegramReply } from "../src/telegram-api";
import {
  MAX_EVENT_TEXT_CHARS,
  MAX_MESSAGE_UNITS,
  MAX_SENDER_NAME_CHARS,
  senderName,
  splitForTelegram,
  suggestedUsername,
} from "../src/telegram-text";
import { bodyStub, call, makeAgent, until } from "./helpers";

/*
 * The agent's Telegram bot (plan 4.10, S6): the seven routes with the real body and its guard in front, the channels
 * core over an in-memory store, and a fake Telegram and a fake API behind, so no test reaches either.
 */

const ORIGIN = "https://playdeck-agents.test";
const CHANNEL_SECRET = "test-channel-token-key-not-a-secret-0123456789";
const MANAGER_TOKEN = "990001:manager-token-for-tests-only-abcdefghijkl";
const MANAGER_USERNAME = "makers_hub_bot";
const OWNER_TG = "5550001";
const STRANGER_TG = "5550002";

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

interface TelegramCall {
  readonly token: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly at: number;
}

function ok(result: unknown): TelegramReply {
  return { ok: true, result };
}

class FakeTelegram implements TelegramApi {
  readonly calls: TelegramCall[] = [];
  /** Bot id to the token getManagedBotToken gives for it. */
  readonly tokens = new Map<string, string>();
  /** Bot id to its webhook, as setWebhook left it. */
  readonly webhooks = new Map<string, { readonly url: unknown; readonly secret: unknown; readonly allowed: unknown }>();
  canManageBots = true;
  down = false;
  /** What sendMessage answers next, in order, before it goes back to sending. */
  readonly sendAnswers: TelegramReply[] = [];
  #nextMessageId = 900;

  constructor(private readonly clock: () => number) {}

  async call(token: string, method: string, params: Readonly<Record<string, unknown>>): Promise<TelegramReply> {
    this.calls.push({ token, method, params: structuredClone({ ...params }), at: this.clock() });
    if (this.down) return { ok: false, kind: "unavailable", reason: "network" };
    const botId = token.split(":")[0] ?? "";
    switch (method) {
      case "getMe":
        return ok({ id: 990001, is_bot: true, first_name: "Makers", username: MANAGER_USERNAME, can_manage_bots: this.canManageBots });
      case "getManagedBotToken": {
        const made = this.tokens.get(String(params["user_id"]));
        return made === undefined ? { ok: false, kind: "refused", status: 400, description: "Bad Request: bot not found", retryAfter: null } : ok(made);
      }
      case "setWebhook":
        this.webhooks.set(botId, { url: params["url"], secret: params["secret_token"], allowed: params["allowed_updates"] });
        return ok(true);
      case "deleteWebhook":
        this.webhooks.delete(botId);
        return ok(true);
      case "sendMessage": {
        const scripted = this.sendAnswers.shift();
        if (scripted !== undefined) return scripted;
        this.#nextMessageId += 1;
        return ok({ message_id: this.#nextMessageId, chat: { id: params["chat_id"] }, text: params["text"] });
      }
      default:
        return { ok: false, kind: "refused", status: 404, description: "Not Found", retryAfter: null };
    }
  }

  named(method: string): TelegramCall[] {
    return this.calls.filter((entry) => entry.method === method);
  }
}

class FakeApi implements ChannelEvents {
  readonly sent: ChannelEvent[] = [];
  /** The status the API answers each event with, in order; 202 once these run out. */
  readonly statuses: number[] = [];
  /** Runs while the next event is on its way, as another call can reach the object then; used once. */
  duringSend: (() => Promise<void>) | null = null;

  async send(event: ChannelEvent): Promise<Delivery> {
    this.sent.push(structuredClone(event));
    const during = this.duringSend;
    this.duringSend = null;
    if (during !== null) await during();
    return deliveryOf(this.statuses.shift() ?? 202);
  }
}

/** A clock whose sleeps can be held, so a test can look at a delivery while it waits for its turn. */
class FakeClock {
  now = Date.now();
  hold = false;
  readonly sleeps: number[] = [];
  readonly #waiting: { readonly wakeAt: number; readonly wake: () => void }[] = [];

  sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    if (!this.hold) {
      this.now += ms;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.#waiting.push({ wakeAt: this.now + ms, wake: resolve }));
  }

  get waiting(): number {
    return this.#waiting.length;
  }

  /** Wakes the earliest sleeper, moving the clock to its time. False when nobody sleeps. */
  wakeNext(): boolean {
    this.#waiting.sort((a, b) => a.wakeAt - b.wakeAt);
    const next = this.#waiting.shift();
    if (next === undefined) return false;
    this.now = Math.max(this.now, next.wakeAt);
    next.wake();
    return true;
  }
}

// ---- The rig: the routes over a core per agent, as AgentChannels is one object per agent ----

class Rig {
  readonly clock = new FakeClock();
  readonly telegram = new FakeTelegram(() => this.clock.now);
  readonly api = new FakeApi();
  readonly stores = new Map<string, MemoryStore>();
  readonly cores = new Map<string, ChannelCore>();
  readonly managerStore = new MemoryStore();
  readonly index = new ManagerIndex(this.managerStore);
  configured = true;
  readonly deps: TelegramRouteDeps = {
    channelsFor: (_env, agent) => (this.configured ? this.core(agent) : null),
    manager: () => (this.configured ? this.index : null),
    keys: () => (this.configured ? deriveChannelKeys(CHANNEL_SECRET) : Promise.resolve(null)),
    managerToken: () => (this.configured ? MANAGER_TOKEN : undefined),
    telegram: this.telegram,
  };
  readonly handlers = makeTelegramHandlers(this.deps);

  core(agent: string): ChannelCore {
    const known = this.cores.get(agent);
    if (known !== undefined) return known;
    const store = new MemoryStore();
    const core = new ChannelCore({
      store,
      telegram: this.telegram,
      events: this.api,
      keys: () => deriveChannelKeys(CHANNEL_SECRET),
      managerToken: () => MANAGER_TOKEN,
      mayReceive: async (name) => (await (await bodyStub(name)).guard(CHANNEL_POWER, { recheck: false })).allowed,
      clock: { now: () => this.clock.now, sleep: (ms) => this.clock.sleep(ms) },
    });
    this.stores.set(agent, store);
    this.cores.set(agent, core);
    return core;
  }

  store(agent: string): MemoryStore {
    const store = this.stores.get(agent);
    if (store === undefined) throw new Error(`no store for ${agent}`);
    return store;
  }
}

interface RouteOptions {
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly params?: Readonly<Record<string, string>>;
}

/** Every answer a test got, so the token test can read them all. */
const answers: string[] = [];

async function route(handler: Handler, method: string, path: string, options: RouteOptions = {}): Promise<Response> {
  const headers = new Headers(options.headers);
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) {
    headers.set("Content-Type", "application/json");
    init.body = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
  }
  const request = new Request(`${ORIGIN}${path}`, init);
  const response = await handler({ request, env, params: options.params ?? {}, now: rig.clock.now });
  answers.push(await response.clone().text());
  return response;
}

async function jsonOf(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new Error("expected a JSON object");
  return Object.fromEntries(Object.entries(body));
}

function startLink(agent: string, owner: string = OWNER_TG): Promise<Response> {
  return route(rig.handlers.telegramLink, "POST", `/internal/agents/${agent}/telegram/link`, {
    params: { name: agent },
    body: { owner_telegram_id: owner },
  });
}

function status(agent: string): Promise<Response> {
  return route(rig.handlers.telegramStatus, "GET", `/internal/agents/${agent}/telegram`, { params: { name: agent } });
}

function unlink(agent: string): Promise<Response> {
  return route(rig.handlers.telegramUnlink, "DELETE", `/internal/agents/${agent}/telegram`, { params: { name: agent } });
}

let nextUpdateId = 1_000;

async function managedBot(creator: string, botId: string, username: string, updateId = (nextUpdateId += 1), secret?: string): Promise<Response> {
  const header = secret ?? (await deriveChannelKeys(CHANNEL_SECRET))?.managerWebhookSecret ?? "";
  return route(rig.handlers.telegramManagerWebhook, "POST", MANAGER_WEBHOOK_PATH, {
    headers: { [SECRET_HEADER]: header },
    body: {
      update_id: updateId,
      managed_bot: {
        user: { id: Number(creator), is_bot: false, first_name: "Ada" },
        bot: { id: Number(botId), is_bot: true, first_name: "Helper", username },
      },
    },
  });
}

interface Linked {
  readonly agent: string;
  readonly userId: string;
  readonly botId: string;
  readonly token: string;
  readonly secret: string;
}

let nextBotId = 7_770_000;

/** An active agent at verified whose owner linked a bot through the manager. */
async function linkedAgent(): Promise<Linked> {
  const { name: agent, userId } = await makeAgent("verified");
  const started = await startLink(agent);
  expect(started.status).toBe(200);
  const username = String((await jsonOf(started))["suggested_username"]);
  nextBotId += 1;
  const botId = String(nextBotId);
  const token = `${botId}:AAH${crypto.randomUUID().replaceAll("-", "")}`;
  rig.telegram.tokens.set(botId, token);
  expect((await managedBot(OWNER_TG, botId, username)).status).toBe(200);
  const hook = rig.telegram.webhooks.get(botId);
  if (hook === undefined || typeof hook.secret !== "string") throw new Error("no webhook was set");
  return { agent, userId, botId, token, secret: hook.secret };
}

interface UpdateShape {
  readonly from?: string;
  readonly chat?: string;
  readonly chatType?: string;
  readonly isBot?: boolean;
  readonly text?: string;
  readonly messageId?: number;
  readonly updateId?: number;
}

function updateOf(shape: UpdateShape = {}): Record<string, unknown> {
  const from = shape.from ?? STRANGER_TG;
  return {
    update_id: shape.updateId ?? (nextUpdateId += 1),
    message: {
      message_id: shape.messageId ?? 42,
      date: 1_764_720_000,
      from: { id: Number(from), is_bot: shape.isBot ?? false, first_name: "Grace", last_name: "Hopper" },
      chat: { id: Number(shape.chat ?? from), type: shape.chatType ?? "private" },
      text: shape.text ?? "Hello, what do you do?",
    },
  };
}

function postUpdate(linked: Linked, update: Record<string, unknown>, secret: string | null = linked.secret): Promise<Response> {
  return route(rig.handlers.telegramWebhook, "POST", `/tg/${linked.agent}`, {
    params: { name: linked.agent },
    headers: secret === null ? {} : { [SECRET_HEADER]: secret },
    body: update,
  });
}

function deliver(agent: string, body: Record<string, unknown>): Promise<Response> {
  return route(rig.handlers.telegramDeliver, "POST", `/internal/agents/${agent}/telegram/deliver`, { params: { name: agent }, body });
}

async function drain(agent: string): Promise<number | null> {
  return rig.core(agent).drainOutbox();
}

let rig: Rig;
let logLines: string[];

beforeEach(() => {
  rig = new Rig();
  logLines = [];
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logLines.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---- Linking ----

describe("linking a bot through the manager bot", () => {
  it("gives the owner a newbot link that names the manager and a username for the agent", async () => {
    const { name } = await makeAgent("verified");
    const response = await startLink(name);
    expect(response.status).toBe(200);
    const body = await jsonOf(response);
    const username = String(body["suggested_username"]);
    expect(username).toMatch(/^[a-z][a-z0-9_]{4,31}$/);
    expect(username.endsWith("_bot")).toBe(true);
    expect(body["link"]).toBe(`https://t.me/newbot/${MANAGER_USERNAME}/${username}?name=${name}`);
    expect(body["expires_at"]).toBe(rig.clock.now + LINK_TTL_MS);
    expect(await jsonOf(await status(name))).toMatchObject({ linked: false, bot_username: null, pending_expires_at: rig.clock.now + LINK_TTL_MS });
  });

  it("links the bot only when the owner's own account made it, and points its webhook here with a secret", async () => {
    const { name } = await makeAgent("verified");
    const username = String((await jsonOf(await startLink(name)))["suggested_username"]);
    rig.telegram.tokens.set("7700001", "7700001:AAHsomeone-else-token-0123456789abcd");
    // Someone else opened the same link and made a bot: it is not the agent's.
    expect((await managedBot(STRANGER_TG, "7700001", username)).status).toBe(200);
    expect(rig.telegram.named("getManagedBotToken")).toHaveLength(0);
    expect(await jsonOf(await status(name))).toMatchObject({ linked: false });

    rig.telegram.tokens.set("7700002", "7700002:AAHowners-own-bot-token-0123456789ab");
    expect((await managedBot(OWNER_TG, "7700002", "renamed_by_owner_bot")).status).toBe(200);
    const hook = rig.telegram.webhooks.get("7700002");
    expect(hook?.url).toBe(`${ORIGIN}/tg/${name}`);
    expect(hook?.allowed).toEqual(["message"]);
    expect(String(hook?.secret)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await jsonOf(await status(name))).toMatchObject({ linked: true, bot_id: "7700002", bot_username: "renamed_by_owner_bot", pending_expires_at: null });
  });

  it("does not link after the link has run out", async () => {
    const { name } = await makeAgent("verified");
    const username = String((await jsonOf(await startLink(name)))["suggested_username"]);
    rig.clock.now += LINK_TTL_MS + 1;
    rig.telegram.tokens.set("7700003", "7700003:AAHlate-bot-token-0123456789abcdefgh");
    expect((await managedBot(OWNER_TG, "7700003", username)).status).toBe(200);
    expect(await jsonOf(await status(name))).toMatchObject({ linked: false });
  });

  it("takes each managed_bot update once", async () => {
    const { name } = await makeAgent("verified");
    const username = String((await jsonOf(await startLink(name)))["suggested_username"]);
    rig.telegram.tokens.set("7700004", "7700004:AAHtwice-sent-token-0123456789abcdef");
    expect((await managedBot(OWNER_TG, "7700004", username, 55)).status).toBe(200);
    expect((await managedBot(OWNER_TG, "7700004", username, 55)).status).toBe(200);
    expect(rig.telegram.named("getManagedBotToken")).toHaveLength(1);
  });

  it("asks Telegram to send the update again when the bot's webhook could not be set", async () => {
    const { name } = await makeAgent("verified");
    const username = String((await jsonOf(await startLink(name)))["suggested_username"]);
    rig.telegram.tokens.set("7700005", "7700005:AAHretry-later-token-0123456789abcde");
    rig.telegram.down = true;
    expect((await managedBot(OWNER_TG, "7700005", username, 77)).status).toBe(503);
    rig.telegram.down = false;
    expect((await managedBot(OWNER_TG, "7700005", username, 77)).status).toBe(200);
    expect(await jsonOf(await status(name))).toMatchObject({ linked: true });
  });

  it("refuses the manager's webhook without its secret", async () => {
    for (const secret of ["", "wrong-secret"]) {
      expect((await managedBot(OWNER_TG, "7700006", "any_bot", undefined, secret)).status).toBe(401);
    }
    expect(rig.telegram.calls).toHaveLength(0);
  });

  it("answers 503 manager_not_ready while Bot Management Mode is off", async () => {
    const { name } = await makeAgent("verified");
    rig.telegram.canManageBots = false;
    const response = await startLink(name);
    expect(response.status).toBe(503);
    expect(await jsonOf(response)).toEqual({ error: "manager_not_ready" });
  });

  it("refuses a second bot while one is linked", async () => {
    const linked = await linkedAgent();
    const response = await startLink(linked.agent);
    expect(response.status).toBe(409);
    expect(await jsonOf(response)).toEqual({ error: "already_linked" });
  });

  it("refuses a link for a stopped agent, an off agent, and an owner id that is not one", async () => {
    const { name } = await makeAgent("verified");
    expect((await startLink(name, "0123")).status).toBe(400);
    expect((await startLink(name, "-100200")).status).toBe(400);
    await call("POST", `/internal/agents/${name}/stop`);
    expect((await startLink(name)).status).toBe(423);
    await call("POST", `/internal/agents/${name}/level`, { body: { level: "off" } });
    expect((await startLink(name)).status).toBe(410);
  });

  it("unlinks: removes the webhook, forgets the token, and the old secret no longer works", async () => {
    const linked = await linkedAgent();
    const response = await unlink(linked.agent);
    expect(await jsonOf(response)).toEqual({ name: linked.agent, unlinked: true, bot_username: expect.any(String), webhook_removed: true });
    expect(rig.telegram.named("deleteWebhook").map((entry) => entry.token)).toEqual([linked.token]);
    expect(rig.store(linked.agent).data.has("telegram:bot")).toBe(false);
    expect(await jsonOf(await status(linked.agent))).toMatchObject({ linked: false });
    expect((await postUpdate(linked, updateOf())).status).toBe(401);
    expect((await deliver(linked.agent, { conversation: STRANGER_TG, text: "hi" })).status).toBe(409);
    // The manager forgot the bot too: a later update for it links nothing.
    expect(await rig.index.resolveManagedBot({ botId: linked.botId, creatorId: OWNER_TG, now: rig.clock.now })).toBeNull();
  });

  it("forgets a bot whose owner changed in Telegram", async () => {
    const linked = await linkedAgent();
    expect((await managedBot(STRANGER_TG, linked.botId, "taken_over_bot")).status).toBe(200);
    expect(await jsonOf(await status(linked.agent))).toMatchObject({ linked: false });
    expect((await postUpdate(linked, updateOf())).status).toBe(401);
  });

  it("takes a replaced token and sets a new webhook secret", async () => {
    const linked = await linkedAgent();
    const replaced = `${linked.botId}:AAHreplaced-token-0123456789abcdefghij`;
    rig.telegram.tokens.set(linked.botId, replaced);
    expect((await managedBot(OWNER_TG, linked.botId, "same_bot")).status).toBe(200);
    const fresh = rig.telegram.webhooks.get(linked.botId)?.secret;
    expect(fresh).not.toBe(linked.secret);
    expect((await postUpdate(linked, updateOf())).status).toBe(401);
    expect((await postUpdate({ ...linked, secret: String(fresh) }, updateOf())).status).toBe(200);
  });

  it("answers 503 not_configured on every route while a secret or the binding is missing", async () => {
    const linked = await linkedAgent();
    rig.configured = false;
    const responses = [
      await startLink(linked.agent),
      await status(linked.agent),
      await unlink(linked.agent),
      await deliver(linked.agent, { conversation: STRANGER_TG, text: "hi" }),
      await postUpdate(linked, updateOf()),
      await managedBot(OWNER_TG, linked.botId, "x_bot"),
      await route(rig.handlers.telegramManagerSetup, "POST", "/internal/telegram/manager/webhook"),
    ];
    for (const response of responses) {
      expect(response.status).toBe(503);
      expect(await jsonOf(response)).toEqual({ error: "not_configured" });
    }
  });

  it("sets the manager bot's webhook to this host with the derived secret, for managed_bot updates only", async () => {
    const response = await route(rig.handlers.telegramManagerSetup, "POST", "/internal/telegram/manager/webhook");
    expect(await jsonOf(response)).toEqual({ set: true, url: `${ORIGIN}${MANAGER_WEBHOOK_PATH}` });
    const [setCall] = rig.telegram.named("setWebhook");
    expect(setCall?.token).toBe(MANAGER_TOKEN);
    expect(setCall?.params["allowed_updates"]).toEqual(["managed_bot"]);
    expect(setCall?.params["secret_token"]).toBe((await deriveChannelKeys(CHANNEL_SECRET))?.managerWebhookSecret);
  });
});

// ---- The bot's webhook ----

describe("the bot's webhook", () => {
  it("refuses an update without the secret, or with another, and takes nothing", async () => {
    const linked = await linkedAgent();
    for (const secret of [null, "", "not-the-secret", `${linked.secret}x`, "x".repeat(300)]) {
      expect((await postUpdate(linked, updateOf(), secret)).status).toBe(401);
    }
    expect(await drain(linked.agent)).toBeNull();
    expect(rig.api.sent).toHaveLength(0);
  });

  it("answers an unknown or malformed name with an empty 404", async () => {
    const linked = await linkedAgent();
    for (const name of ["nobody-here", "Bad_Name"]) {
      const response = await route(rig.handlers.telegramWebhook, "POST", `/tg/${name}`, {
        params: { name },
        headers: { [SECRET_HEADER]: linked.secret },
        body: updateOf(),
      });
      expect(response.status).toBe(404);
    }
  });

  it("hands a message to the API as the channel event contract says, after answering Telegram", async () => {
    const linked = await linkedAgent();
    const response = await postUpdate(linked, updateOf({ from: STRANGER_TG, messageId: 77, text: "Hello there" }));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    expect(rig.api.sent).toHaveLength(0);
    expect(rig.store(linked.agent).alarm).toBe(rig.clock.now);
    expect(await drain(linked.agent)).toBeNull();
    expect(rig.api.sent).toEqual([
      {
        user_id: linked.userId,
        name: linked.agent,
        channel: "telegram",
        conversation: STRANGER_TG,
        message_id: "77",
        sender_id: STRANGER_TG,
        sender_name: "Grace Hopper",
        sender_is_bot: false,
        text: "Hello there",
      },
    ]);
  });

  it("drops a repeat of an update it already took", async () => {
    const linked = await linkedAgent();
    const update = updateOf({ updateId: 4242 });
    expect((await postUpdate(linked, update)).status).toBe(200);
    expect((await postUpdate(linked, update)).status).toBe(200);
    await drain(linked.agent);
    expect(rig.api.sent).toHaveLength(1);
  });

  it(`lets bots go only ${MAX_BOT_DEPTH} messages deep in a chat, until a person writes or it goes quiet`, async () => {
    const linked = await linkedAgent();
    const group = "-100900";
    const fromBot = (text: string): Record<string, unknown> => updateOf({ from: "6660001", chat: group, chatType: "group", isBot: true, text });
    for (let index = 0; index < MAX_BOT_DEPTH + 2; index += 1) expect((await postUpdate(linked, fromBot(`bot ${index}`))).status).toBe(200);
    await drain(linked.agent);
    expect(rig.api.sent.map((event) => event.text)).toEqual(["bot 0", "bot 1", "bot 2"]);

    await postUpdate(linked, updateOf({ from: STRANGER_TG, chat: group, chatType: "group", text: "a person" }));
    await postUpdate(linked, fromBot("bot again"));
    await drain(linked.agent);
    expect(rig.api.sent.map((event) => event.text).slice(3)).toEqual(["a person", "bot again"]);

    rig.clock.now += BOT_DEPTH_RESET_MS + 1;
    await postUpdate(linked, fromBot("after a quiet spell"));
    await drain(linked.agent);
    expect(rig.api.sent.at(-1)?.text).toBe("after a quiet spell");
    expect(rig.api.sent.at(-1)?.sender_is_bot).toBe(true);
  });

  it("answers 200 and drops every update while the agent is stopped or off", async () => {
    const linked = await linkedAgent();
    await call("POST", `/internal/agents/${linked.agent}/stop`);
    expect((await postUpdate(linked, updateOf({ text: "while stopped" }))).status).toBe(200);
    await call("POST", `/internal/agents/${linked.agent}/resume`);
    expect((await postUpdate(linked, updateOf({ text: "after resume" }))).status).toBe(200);
    await drain(linked.agent);
    await call("POST", `/internal/agents/${linked.agent}/level`, { body: { level: "off" } });
    expect((await postUpdate(linked, updateOf({ text: "while off" }))).status).toBe(200);
    await drain(linked.agent);
    expect(rig.api.sent.map((event) => event.text)).toEqual(["after resume"]);
  });

  it("removes the bot of an agent switched off for good when its next update arrives", async () => {
    const linked = await linkedAgent();
    await call("POST", `/internal/agents/${linked.agent}/level`, { body: { level: "off" } });
    expect((await postUpdate(linked, updateOf({ text: "after off" }))).status).toBe(200);
    expect(rig.telegram.named("deleteWebhook").map((entry) => entry.token)).toEqual([linked.token]);
    expect(rig.store(linked.agent).data.has("telegram:bot")).toBe(false);
    expect(await rig.index.resolveManagedBot({ botId: linked.botId, creatorId: OWNER_TG, now: rig.clock.now })).toBeNull();
    expect((await postUpdate(linked, updateOf({ text: "again" }))).status).toBe(401);
    await drain(linked.agent);
    expect(rig.api.sent).toHaveLength(0);
  });

  it("removes the bot of an agent from the body's switch-off, and does nothing when there is none", async () => {
    const linked = await linkedAgent();
    await call("POST", `/internal/agents/${linked.agent}/level`, { body: { level: "off" } });
    expect(await removeBotOfOffAgent(env, linked.agent, rig.deps)).toBe(true);
    expect(rig.telegram.webhooks.has(linked.botId)).toBe(false);
    expect(rig.store(linked.agent).data.has("telegram:bot")).toBe(false);
    expect(await rig.index.resolveManagedBot({ botId: linked.botId, creatorId: OWNER_TG, now: rig.clock.now })).toBeNull();
    expect(await removeBotOfOffAgent(env, linked.agent, rig.deps)).toBe(false);
    rig.configured = false;
    expect(await removeBotOfOffAgent(env, linked.agent, rig.deps)).toBe(false);
  });

  it("neither sends nor brings back an event an unlink forgot while an earlier one was on its way", async () => {
    const linked = await linkedAgent();
    await postUpdate(linked, updateOf({ text: "first" }));
    await postUpdate(linked, updateOf({ text: "second" }));
    // The API cannot take the first event, and the owner unlinks while it is on its way.
    rig.api.statuses.push(503);
    rig.api.duringSend = async () => {
      expect((await unlink(linked.agent)).status).toBe(200);
    };
    expect(await drain(linked.agent)).toBeNull();
    expect(rig.api.sent.map((event) => event.text)).toEqual(["first"]);
    expect([...rig.store(linked.agent).data.keys()].filter((key) => key.startsWith("outbox:"))).toEqual([]);
    rig.clock.now += OUTBOX_RETRY_DELAYS_MS[0] ?? 0;
    expect(await drain(linked.agent)).toBeNull();
    expect(rig.api.sent).toHaveLength(1);
  });

  it("does not hand on a message taken before a Stop now that came before it was sent", async () => {
    const linked = await linkedAgent();
    await postUpdate(linked, updateOf());
    await call("POST", `/internal/agents/${linked.agent}/stop`);
    expect(await drain(linked.agent)).toBeNull();
    expect(rig.api.sent).toHaveLength(0);
  });

  it("tries the API again 30 s and 2 minutes later when it cannot take an event, then gives up", async () => {
    const linked = await linkedAgent();
    rig.api.statuses.push(503, 503, 503);
    await postUpdate(linked, updateOf());
    const start = rig.clock.now;
    expect(await drain(linked.agent)).toBe(start + (OUTBOX_RETRY_DELAYS_MS[0] ?? 0));
    rig.clock.now = start + (OUTBOX_RETRY_DELAYS_MS[0] ?? 0);
    const second = await drain(linked.agent);
    expect(second).toBe(rig.clock.now + (OUTBOX_RETRY_DELAYS_MS[1] ?? 0));
    rig.clock.now = second ?? 0;
    expect(await drain(linked.agent)).toBeNull();
    expect(rig.api.sent).toHaveLength(3);
  });

  it("does not try again what the API refused for its form", async () => {
    const linked = await linkedAgent();
    rig.api.statuses.push(400);
    await postUpdate(linked, updateOf());
    expect(await drain(linked.agent)).toBeNull();
    expect(rig.api.sent).toHaveLength(1);
  });

  it(`hands on at most ${INBOUND_PER_MINUTE} messages a minute`, async () => {
    const linked = await linkedAgent();
    for (let index = 0; index < INBOUND_PER_MINUTE + 3; index += 1) await postUpdate(linked, updateOf({ text: `m${index}` }));
    await drain(linked.agent);
    expect(rig.api.sent).toHaveLength(INBOUND_PER_MINUTE);
  });

  it("drops edits, media, channel posts and messages sent on behalf of a chat", async () => {
    const linked = await linkedAgent();
    const plain = updateOf();
    const message = plain["message"];
    if (typeof message !== "object" || message === null) throw new Error("no message");
    const shapes: Record<string, unknown>[] = [
      { update_id: 1, edited_message: message },
      { update_id: 2, channel_post: message },
      { update_id: 3, message: { ...message, text: undefined, photo: [{ file_id: "x" }] } },
      { update_id: 4, message: { ...message, sender_chat: { id: -100555, type: "supergroup" } } },
      { update_id: 5, message: { ...message, text: "   " } },
      { update_id: 6, message: { ...message, chat: { id: 1234, type: "private" } } },
      { update_id: 7, message: { ...message, chat: { id: -1009, type: "channel" } } },
    ];
    for (const shape of shapes) expect((await postUpdate(linked, shape)).status).toBe(200);
    expect(await drain(linked.agent)).toBeNull();
    expect(rig.api.sent).toHaveLength(0);
  });

  it("cuts the text and the sender's name to the event's limits and removes invisible characters", () => {
    const update = updateOf({ text: `${"x".repeat(MAX_EVENT_TEXT_CHARS)}\u0000tail😀` });
    const message = readUpdate(update);
    expect(message?.text).toBe("x".repeat(MAX_EVENT_TEXT_CHARS));
    const name = senderName({ id: "1", isBot: false, firstName: `‮evil​${"n".repeat(100)}`, lastName: null, username: null });
    expect(name.startsWith("eviln")).toBe(true);
    expect([...name]).toHaveLength(MAX_SENDER_NAME_CHARS);
    expect(senderName({ id: "1", isBot: false, firstName: "​", lastName: null, username: "grace" })).toBe("@grace");
  });

  it("reads a managed_bot update only when a person made a bot", () => {
    const user = { id: 1, is_bot: false, first_name: "A" };
    const bot = { id: 2, is_bot: true, first_name: "B", username: "b_bot" };
    expect(readManagedBot({ update_id: 1, managed_bot: { user, bot } })).toEqual({ updateId: 1, botId: "2", botUsername: "b_bot", creatorId: "1" });
    expect(readManagedBot({ update_id: 1, managed_bot: { user: bot, bot } })).toBeNull();
    expect(readManagedBot({ update_id: 1, managed_bot: { user, bot: { ...bot, username: undefined } } })).toBeNull();
    expect(readManagedBot({ update_id: 1, message: {} })).toBeNull();
  });
});

// ---- Delivering ----

describe("delivering a reply", () => {
  async function heardFrom(linked: Linked, chat: string = STRANGER_TG): Promise<void> {
    await postUpdate(linked, updateOf({ from: chat, messageId: 42 }));
    await drain(linked.agent);
  }

  it("sends to a chat the bot heard from, as a reply to its message, with no link previews", async () => {
    const linked = await linkedAgent();
    await heardFrom(linked);
    const response = await deliver(linked.agent, { conversation: STRANGER_TG, text: "Here is what I do.", reply_to: "42" });
    expect(response.status).toBe(200);
    expect(await jsonOf(response)).toEqual({ name: linked.agent, sent: true, parts: 1, message_ids: [901] });
    const [sent] = rig.telegram.named("sendMessage");
    expect(sent?.token).toBe(linked.token);
    expect(sent?.params).toEqual({
      chat_id: Number(STRANGER_TG),
      text: "Here is what I do.",
      link_preview_options: { is_disabled: true },
      reply_parameters: { message_id: 42, allow_sending_without_reply: true },
    });
  });

  it("refuses a chat the bot never heard from, so the API's key cannot make it write to anyone", async () => {
    const linked = await linkedAgent();
    const response = await deliver(linked.agent, { conversation: "5559999", text: "hello" });
    expect(response.status).toBe(403);
    expect(await jsonOf(response)).toEqual({ error: "conversation_unknown" });
    expect(rig.telegram.named("sendMessage")).toHaveLength(0);
  });

  it("splits a long reply into messages Telegram takes, three seconds apart, replying with the first only", async () => {
    const linked = await linkedAgent();
    await heardFrom(linked);
    const paragraph = `${"word ".repeat(700).trim()}\n\n`;
    const text = paragraph.repeat(3).trim();
    const response = await deliver(linked.agent, { conversation: STRANGER_TG, text, reply_to: "42" });
    expect(response.status).toBe(200);
    const sends = rig.telegram.named("sendMessage");
    expect(sends.length).toBeGreaterThan(1);
    for (const sent of sends) expect(String(sent.params["text"]).length).toBeLessThanOrEqual(MAX_MESSAGE_UNITS);
    expect(sends.map((sent) => String(sent.params["text"])).join("\n\n").replace(/\s+/g, " ")).toBe(text.replace(/\s+/g, " "));
    expect(sends.map((sent) => "reply_parameters" in sent.params)).toEqual(sends.map((_, index) => index === 0));
    for (let index = 1; index < sends.length; index += 1) {
      expect((sends[index]?.at ?? 0) - (sends[index - 1]?.at ?? 0)).toBeGreaterThanOrEqual(SEND_GAP_MS);
    }
  });

  it("sends one message every three seconds per bot and refuses with 429 past ten seconds of waiting", async () => {
    const linked = await linkedAgent();
    await heardFrom(linked);
    rig.clock.hold = true;
    const long = `${"a".repeat(4000)}\n\n${"b".repeat(4000)}\n\n${"c".repeat(4000)}`;
    const first = deliver(linked.agent, { conversation: STRANGER_TG, text: long });
    await until(() => rig.clock.waiting === 1, "the first reply to wait for its second part");
    const second = deliver(linked.agent, { conversation: STRANGER_TG, text: "short" });
    await until(() => rig.clock.waiting === 2, "the second reply to queue");
    const third = await deliver(linked.agent, { conversation: STRANGER_TG, text: "one more" });
    expect(third.status).toBe(429);
    const refused = await jsonOf(third);
    expect(refused["error"]).toBe("rate_limited");
    expect(Number(refused["retry_after_ms"])).toBeGreaterThan(MAX_SEND_WAIT_MS);
    expect(third.headers.get("Retry-After")).toMatch(/^[0-9]+$/);

    let settled = 0;
    void first.then(() => (settled += 1));
    void second.then(() => (settled += 1));
    while (settled < 2) {
      rig.clock.wakeNext();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    const times = rig.telegram.named("sendMessage").map((sent) => sent.at);
    expect(times).toHaveLength(4);
    for (let index = 1; index < times.length; index += 1) expect((times[index] ?? 0) - (times[index - 1] ?? 0)).toBe(SEND_GAP_MS);
  });

  it("passes Telegram's own flood wait back to the API", async () => {
    const linked = await linkedAgent();
    await heardFrom(linked);
    rig.telegram.sendAnswers.push({ ok: false, kind: "refused", status: 429, description: "Too Many Requests: retry after 7", retryAfter: 7 });
    const response = await deliver(linked.agent, { conversation: STRANGER_TG, text: "hello" });
    expect(response.status).toBe(429);
    expect(await jsonOf(response)).toEqual({ error: "telegram_rate_limited", retry_after_ms: 7000, parts_sent: 0 });
  });

  it("refuses while stopped or off, and refuses text it would not send", async () => {
    const linked = await linkedAgent();
    await heardFrom(linked);
    const cases: [Record<string, unknown>, number, string][] = [
      [{ conversation: STRANGER_TG, text: "   " }, 400, "text_invalid"],
      [{ conversation: STRANGER_TG, text: "a\u0000b" }, 400, "text_invalid"],
      [{ conversation: STRANGER_TG, text: "x".repeat(MAX_DELIVER_UNITS + 1) }, 400, "text_too_long"],
      [{ conversation: "abc", text: "hi" }, 400, "conversation_invalid"],
      [{ conversation: STRANGER_TG, text: "hi", reply_to: 42 }, 400, "reply_to_invalid"],
    ];
    for (const [body, statusCode, error] of cases) {
      const response = await deliver(linked.agent, body);
      expect(response.status).toBe(statusCode);
      expect((await jsonOf(response))["error"]).toBe(error);
    }
    await call("POST", `/internal/agents/${linked.agent}/stop`);
    expect((await deliver(linked.agent, { conversation: STRANGER_TG, text: "hi" })).status).toBe(423);
    await call("POST", `/internal/agents/${linked.agent}/level`, { body: { level: "off" } });
    expect((await deliver(linked.agent, { conversation: STRANGER_TG, text: "hi" })).status).toBe(410);
    expect(rig.telegram.named("sendMessage")).toHaveLength(0);
  });
});

// ---- The token ----

describe("the bot's token", () => {
  it("is never in an answer, a log line or storage in the clear", async () => {
    const linked = await linkedAgent();
    await postUpdate(linked, updateOf({ text: "hello" }));
    await drain(linked.agent);
    await deliver(linked.agent, { conversation: STRANGER_TG, text: "hi back" });
    rig.telegram.sendAnswers.push({ ok: false, kind: "refused", status: 403, description: "Forbidden: bot was blocked by the user", retryAfter: null });
    await deliver(linked.agent, { conversation: STRANGER_TG, text: "again" });
    rig.telegram.down = true;
    await deliver(linked.agent, { conversation: STRANGER_TG, text: "and again" });
    rig.telegram.down = false;
    await status(linked.agent);
    await unlink(linked.agent);

    const secretPart = linked.token.split(":")[1] ?? linked.token;
    expect(answers.length).toBeGreaterThan(5);
    for (const answer of answers) expect(answer).not.toContain(secretPart);
    expect(logLines.length).toBeGreaterThan(0);
    for (const line of logLines) expect(line).not.toContain(secretPart);
    expect(rig.telegram.named("sendMessage").every((sent) => sent.token === linked.token)).toBe(true);
  });

  it("is kept sealed while linked", async () => {
    const linked = await linkedAgent();
    const stored = JSON.stringify([...rig.store(linked.agent).data]);
    expect(stored).not.toContain(linked.token.split(":")[1]);
    expect(stored).not.toContain(linked.secret);
  });

  it("round-trips through sealing, and opens nowhere else", async () => {
    const keys = await deriveChannelKeys(CHANNEL_SECRET);
    const other = await deriveChannelKeys(`${CHANNEL_SECRET}-other`);
    if (keys === null || other === null) throw new Error("keys");
    const token = "123456:AAHround-trip-token-0123456789abcdefgh";
    const sealed = await sealToken(keys.tokenKey, token, tokenContext("ada", "123456"));
    expect(sealed.data).not.toContain("round-trip");
    expect(await openToken(keys.tokenKey, sealed, tokenContext("ada", "123456"))).toEqual({ ok: true, token });
    expect(await openToken(keys.tokenKey, sealed, tokenContext("bob", "123456"))).toEqual({ ok: false, reason: "unreadable" });
    expect(await openToken(other.tokenKey, sealed, tokenContext("ada", "123456"))).toEqual({ ok: false, reason: "unreadable" });
    const flipped = { ...sealed, data: `${sealed.data.slice(0, 4)}${sealed.data[4] === "A" ? "B" : "A"}${sealed.data.slice(5)}` };
    expect(await openToken(keys.tokenKey, flipped, tokenContext("ada", "123456"))).toEqual({ ok: false, reason: "unreadable" });
    expect(await openToken(keys.tokenKey, { ...sealed, iv: "!!" }, tokenContext("ada", "123456"))).toEqual({ ok: false, reason: "unreadable" });
    const again = await sealToken(keys.tokenKey, token, tokenContext("ada", "123456"));
    expect(again.iv).not.toBe(sealed.iv);
  });

  it("needs a CHANNEL_TOKEN_KEY of at least 32 characters, and derives the same manager secret every time", async () => {
    expect(await deriveChannelKeys(undefined)).toBeNull();
    expect(await deriveChannelKeys("short")).toBeNull();
    const one = await deriveChannelKeys(CHANNEL_SECRET);
    const two = await deriveChannelKeys(CHANNEL_SECRET);
    expect(one?.managerWebhookSecret).toBe(two?.managerWebhookSecret);
    expect(one?.managerWebhookSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("compares webhook secrets by digest", async () => {
    const secret = randomSecret();
    const digest = await secretDigest(secret);
    expect(await secretMatches(secret, digest)).toBe(true);
    expect(await secretMatches(`${secret}x`, digest)).toBe(false);
    expect(await secretMatches(secret, "not-a-digest")).toBe(false);
  });

  it("removes the token from what Telegram writes back", async () => {
    const token = "42:AAHquoted-token-0123456789abcdefghijk";
    const reply = await readReply(Response.json({ ok: false, error_code: 401, description: `Unauthorized ${token}` }, { status: 401 }), token);
    expect(reply).toEqual({ ok: false, kind: "refused", status: 401, description: "Unauthorized [token]", retryAfter: null });
  });
});

// ---- Text and rules ----

describe("text and rules", () => {
  it("cuts a reply at paragraph, line or word ends and never inside a surrogate pair", () => {
    expect(splitForTelegram("  ")).toEqual([]);
    expect(splitForTelegram("short")).toEqual(["short"]);
    const emoji = "😀".repeat(MAX_MESSAGE_UNITS);
    const parts = splitForTelegram(emoji);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(MAX_MESSAGE_UNITS);
      expect(part.length % 2).toBe(0);
    }
    expect(parts.join("")).toBe(emoji);
    const lines = `${"l".repeat(3500)}\n${"m".repeat(3500)}`;
    expect(splitForTelegram(lines)).toEqual(["l".repeat(3500), "m".repeat(3500)]);
  });

  it("suggests a username Telegram takes for every agent name", () => {
    for (const name of ["ada", "9lives", "a-very-long-agent-name-at-thirty", "x-y"]) {
      const username = suggestedUsername(name, "abc234");
      expect(username).toMatch(/^[a-z][a-z0-9_]{4,31}$/);
      expect(username.endsWith("_abc234_bot")).toBe(true);
      expect(username).not.toContain("__");
    }
  });

  it("treats channels as a verified power", () => {
    expect(POWERS[CHANNEL_POWER]).toBe("verified");
  });
});
