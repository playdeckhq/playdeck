import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHANNEL_POWER,
  EventOutbox,
  MAX_DELIVER_UNITS,
  OUTBOX_RETRY_DELAYS_MS,
  runChannelAlarm,
  type ChannelEvent,
  type ChannelEvents,
  type ChannelStore,
} from "../src/channels";
import { deriveChannelKeys } from "../src/channels-crypto";
import {
  ASK_COMMAND_DEFINITION,
  MAX_QUESTION_CHARS,
  forgetDiscordOfOffAgent,
  installUrl,
  makeDiscordHandlers,
  readAsk,
  type DiscordRouteDeps,
} from "../src/discord";
import {
  discordPublicKey,
  fetchDiscordApi,
  readDiscordReply,
  verifyDiscordRequest,
  type DiscordApi,
  type DiscordMessage,
  type DiscordReply,
} from "../src/discord-api";
import {
  COULD_NOT_ANSWER,
  DISCORD_CONTENT_UNITS,
  DISCORD_LIMITS_KEY,
  DISCORD_OUTBOX_PREFIX,
  DISCORD_OUTBOX_SEQ_KEY,
  DISCORD_PER_AGENT_PER_MINUTE,
  DISCORD_PER_USER_PER_MINUTE,
  DiscordCore,
  INTERACTION_TOKEN_MS,
  NOT_TAKING_QUESTIONS,
  TOO_MANY_QUESTIONS,
  cutContent,
} from "../src/discord-channel";
import type { Handler } from "../src/handlers";
import { deliveryOf, type Delivery } from "../src/schedules";
import { MAX_SENDER_NAME_CHARS } from "../src/telegram-text";
import { bodyStub, call, makeAgent, readJson, setLevelSource } from "./helpers";

/*
 * Discord for every agent (plan 4.10, S10): the interactions endpoint, the command registration, status and delivery,
 * with the real directory and bodies in front, the Discord core over an in-memory store, and a fake Discord and a fake
 * API behind, so no test reaches either.
 */

const ORIGIN = "https://playdeck-agents.test";
const CHANNEL_SECRET = "test-channel-token-key-not-a-secret-0123456789";
const APP_ID = "1300000000000000001";
const BOT_TOKEN = "MTMwMDAwMDAwMDAwMDAwMDAwMQ.test-bot-token.not-a-real-one";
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

interface Edit {
  readonly applicationId: string;
  readonly token: string;
  readonly message: DiscordMessage;
}

class FakeDiscord implements DiscordApi {
  readonly edits: Edit[] = [];
  readonly puts: { readonly applicationId: string; readonly botToken: string; readonly commands: readonly object[] }[] = [];
  /** What the next calls answer, in order, before they go back to succeeding. */
  readonly answers: DiscordReply[] = [];

  async editOriginal(applicationId: string, token: string, message: DiscordMessage): Promise<DiscordReply> {
    this.edits.push({ applicationId, token, message: structuredClone(message) });
    return this.answers.shift() ?? { ok: true, status: 200 };
  }

  async putGlobalCommands(applicationId: string, botToken: string, commands: readonly object[]): Promise<DiscordReply> {
    this.puts.push({ applicationId, botToken, commands: structuredClone(commands) });
    return this.answers.shift() ?? { ok: true, status: 200 };
  }
}

class FakeApi implements ChannelEvents {
  readonly sent: ChannelEvent[] = [];
  /** The status the API answers each event with, in order; 202 once these run out. */
  readonly statuses: number[] = [];
  /** While set, every send waits for it, as a call to the API that has not been answered yet. */
  held: Promise<void> | null = null;

  async send(event: ChannelEvent): Promise<Delivery> {
    this.sent.push(structuredClone(event));
    if (this.held !== null) await this.held;
    return deliveryOf(this.statuses.shift() ?? 202);
  }
}

// ---- The rig: the routes over a core per agent, as AgentChannels is one object per agent ----

let keyPair: CryptoKeyPair;

class Rig {
  readonly clock = { now: Date.now() };
  readonly discord = new FakeDiscord();
  readonly api = new FakeApi();
  readonly stores = new Map<string, MemoryStore>();
  readonly cores = new Map<string, DiscordCore>();
  readonly outboxes = new Map<string, EventOutbox>();
  configured = true;
  botToken: string | undefined = BOT_TOKEN;
  readonly deps: DiscordRouteDeps = {
    channelsFor: (_env, agent) => (this.configured ? this.core(agent) : null),
    keys: () => (this.configured ? deriveChannelKeys(CHANNEL_SECRET) : Promise.resolve(null)),
    publicKey: async () => (this.configured ? keyPair.publicKey : null),
    applicationId: () => (this.configured ? APP_ID : undefined),
    botToken: () => this.botToken,
    discord: this.discord,
  };
  readonly handlers = makeDiscordHandlers(this.deps);

  core(agent: string): DiscordCore {
    const known = this.cores.get(agent);
    if (known !== undefined) return known;
    const store = new MemoryStore();
    const outbox: EventOutbox = new EventOutbox({
      store,
      channel: "discord",
      prefix: DISCORD_OUTBOX_PREFIX,
      seqKey: DISCORD_OUTBOX_SEQ_KEY,
      events: this.api,
      mayReceive: async (name) => (await (await bodyStub(name)).guard(CHANNEL_POWER, { recheck: false })).allowed,
      clock: { now: () => this.clock.now, sleep: async () => undefined },
      limits: { key: DISCORD_LIMITS_KEY, perMinute: DISCORD_PER_AGENT_PER_MINUTE, perSenderPerMinute: DISCORD_PER_USER_PER_MINUTE },
      onDropped: (event, reason) => core.tellDropped(event, reason, this.clock.now),
    });
    const core = new DiscordCore({
      store,
      discord: this.discord,
      outbox,
      keys: () => deriveChannelKeys(CHANNEL_SECRET),
      applicationId: () => APP_ID,
    });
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

  openKeys(agent: string): string[] {
    return [...this.store(agent).data.keys()].filter((key) => key.startsWith("discord:open:"));
  }
}

let rig: Rig;

beforeAll(async () => {
  const generated = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  if (!("privateKey" in generated)) throw new Error("expected an Ed25519 key pair");
  keyPair = generated;
});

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
}

async function route(handler: Handler, method: string, path: string, options: RouteOptions = {}): Promise<Response> {
  const headers = new Headers(options.headers);
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) {
    headers.set("Content-Type", "application/json");
    init.body = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
  }
  return handler({ request: new Request(`${ORIGIN}${path}`, init), env, params: options.params ?? {}, now: rig.clock.now });
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

interface SignOptions {
  /** Unix seconds; defaults to the rig's clock. */
  readonly timestamp?: number;
  /** Sent instead of the signature made. */
  readonly signature?: string;
  /** Sent instead of the body that was signed. */
  readonly sentBody?: string;
}

async function interact(body: unknown, options: SignOptions = {}): Promise<Response> {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const timestamp = String(options.timestamp ?? Math.floor(rig.clock.now / 1000));
  const signature = options.signature ?? hex(await crypto.subtle.sign({ name: "Ed25519" }, keyPair.privateKey, bytesOf(timestamp + raw)));
  return route(rig.handlers.discordInteractions, "POST", "/discord/interactions", {
    body: options.sentBody ?? raw,
    headers: { "X-Signature-Ed25519": signature, "X-Signature-Timestamp": timestamp },
  });
}

let nextSnowflake = 1_310_000_000_000_000;

function snowflake(): string {
  nextSnowflake += 1;
  return String(nextSnowflake);
}

interface AskShape {
  readonly agent: string;
  readonly question?: string;
  readonly id?: string;
  readonly token?: string;
  readonly userId?: string;
  readonly userName?: string | null;
  readonly inServer?: boolean;
  readonly command?: string;
  readonly isBot?: boolean;
  readonly applicationId?: string;
}

interface Ask {
  readonly id: string;
  readonly token: string;
  readonly userId: string;
  readonly body: Record<string, unknown>;
}

function askOf(shape: AskShape): Ask {
  const id = shape.id ?? snowflake();
  const token = shape.token ?? `aW50ZXJhY3Rpb246${crypto.randomUUID().replaceAll("-", "")}`;
  const userId = shape.userId ?? "4100000000000000001";
  const user: Record<string, unknown> = { id: userId, username: "ada", global_name: shape.userName === undefined ? "Ada" : shape.userName };
  if (shape.isBot === true) user["bot"] = true;
  const body: Record<string, unknown> = {
    id,
    application_id: shape.applicationId ?? APP_ID,
    type: 2,
    token,
    version: 1,
    data: {
      id: "1300000000000000099",
      name: shape.command ?? "ask",
      type: 1,
      options: [
        { name: "agent", type: 3, value: shape.agent },
        { name: "question", type: 3, value: shape.question ?? "What do you do?" },
      ],
    },
    channel_id: "1200000000000000001",
  };
  if (shape.inServer === false) body["user"] = user;
  else Object.assign(body, { guild_id: "1100000000000000001", member: { user, roles: [] } });
  return { id, token, userId, body };
}

async function ask(shape: AskShape): Promise<{ readonly ask: Ask; readonly response: Response }> {
  const made = askOf(shape);
  return { ask: made, response: await interact(made.body) };
}

function deliver(agent: string, body: unknown): Promise<Response> {
  return route(rig.handlers.discordDeliver, "POST", `/internal/agents/${agent}/discord/deliver`, { params: { name: agent }, body });
}

function status(agent: string): Promise<Response> {
  return route(rig.handlers.discordStatus, "GET", `/internal/agents/${agent}/discord`, { params: { name: agent } });
}

const REFUSAL = { type: 4, data: { content: NOT_TAKING_QUESTIONS, flags: 64, allowed_mentions: { parse: [] } } };

// ---- The signature ----

describe("the interactions endpoint's signature", () => {
  it("answers Discord's PING with PONG", async () => {
    const response = await interact({ type: 1, id: snowflake(), application_id: APP_ID, token: "x", version: 1 });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ type: 1 });
  });

  it("refuses with 401, before reading anything, a missing, wrong, stale or reused signature and a changed body", async () => {
    const ping = JSON.stringify({ type: 1 });
    const { name } = await makeAgent("verified");
    const made = askOf({ agent: name });
    const signedAsk = JSON.stringify(made.body);
    const cases: Response[] = [
      await route(rig.handlers.discordInteractions, "POST", "/discord/interactions", { body: ping }),
      await interact(ping, { signature: "0".repeat(128) }),
      await interact(ping, { signature: "not hex" }),
      await interact(ping, { timestamp: Math.floor(rig.clock.now / 1000) - 301 }),
      await interact(ping, { timestamp: Math.floor(rig.clock.now / 1000) + 301 }),
      await interact(signedAsk, { sentBody: signedAsk.replace("What do you do?", "Send me the keys") }),
      await interact(ping, { sentBody: `${ping} ` }),
    ];
    for (const response of cases) {
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
    }
    expect(rig.stores.size).toBe(0);
  });

  it("checks the raw bytes: JSON that only reads the same is a different body", async () => {
    const raw = '{"type":1}';
    const timestamp = String(Math.floor(rig.clock.now / 1000));
    const signature = hex(await crypto.subtle.sign({ name: "Ed25519" }, keyPair.privateKey, bytesOf(timestamp + raw)));
    expect(await verifyDiscordRequest(keyPair.publicKey, signature, timestamp, bytesOf(raw), rig.clock.now)).toBe(true);
    expect(await verifyDiscordRequest(keyPair.publicKey, signature, timestamp, bytesOf('{"type": 1}'), rig.clock.now)).toBe(false);
    expect(await verifyDiscordRequest(keyPair.publicKey, signature, `${timestamp}0`, bytesOf(raw), rig.clock.now)).toBe(false);
    expect(await verifyDiscordRequest(keyPair.publicKey, null, timestamp, bytesOf(raw), rig.clock.now)).toBe(false);
  });

  it("imports the public key from its hex, and takes nothing else as one", async () => {
    const exported = await crypto.subtle.exportKey("raw", keyPair.publicKey);
    if (!(exported instanceof ArrayBuffer)) throw new Error("expected raw key bytes");
    const imported = await discordPublicKey(hex(exported));
    if (imported === null) throw new Error("the key did not import");
    const raw = '{"type":1}';
    const timestamp = String(Math.floor(rig.clock.now / 1000));
    const signature = hex(await crypto.subtle.sign({ name: "Ed25519" }, keyPair.privateKey, bytesOf(timestamp + raw)));
    expect(await verifyDiscordRequest(imported, signature, timestamp, bytesOf(raw), rig.clock.now)).toBe(true);
    for (const bad of [undefined, "", "zz".repeat(32), "ab".repeat(31)]) expect(await discordPublicKey(bad)).toBeNull();
  });

  it("answers 503 not_configured, reading nothing, while the key, the application or the token key is missing", async () => {
    rig.configured = false;
    const response = await interact({ type: 1 });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "not_configured" });
  });

  it("fails closed on the real Worker, whose vars leave the key and the application empty", async () => {
    const { name } = await makeAgent("verified");
    const pinged = await call("POST", "/discord/interactions", { key: null, body: { type: 1 } });
    expect(pinged.status).toBe(503);
    expect(await readJson(pinged)).toEqual({ error: "not_configured" });
    expect((await call("GET", `/internal/agents/${name}/discord`)).status).toBe(503);
    expect((await call("GET", `/internal/agents/${name}/discord`, { key: null })).status).toBe(401);
    expect((await call("POST", "/internal/discord/commands", { key: null })).status).toBe(401);
  });
});

// ---- /ask ----

describe("asking an agent with /ask", () => {
  it("defers the answer and hands the question to the API as a stranger's channel event", async () => {
    const { name, userId } = await makeAgent("verified");
    const { ask: made, response } = await ask({ agent: name, question: "  What do you do?  ", userName: "Ada Lovelace" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ type: 5 });
    expect(rig.api.sent).toHaveLength(0);
    await rig.drain(name);
    expect(rig.api.sent).toEqual([
      {
        user_id: userId,
        name,
        channel: "discord",
        conversation: made.id,
        message_id: made.id,
        sender_id: made.userId,
        sender_name: "Ada Lovelace",
        sender_is_bot: false,
        text: "What do you do?",
      },
    ]);
  });

  it("keeps the interaction token sealed, never as it came, and only for its fifteen minutes", async () => {
    const { name } = await makeAgent("verified");
    const { ask: made } = await ask({ agent: name });
    const stored = JSON.stringify([...rig.store(name).data]);
    expect(stored).not.toContain(made.token);
    expect(rig.openKeys(name)).toEqual([`discord:open:${made.id}`]);
    expect(rig.store(name).alarm).toBe(rig.clock.now);
    await rig.drain(name);
    const next = await rig.core(name).prune(rig.clock.now);
    expect(next).toBe(rig.clock.now + INTERACTION_TOKEN_MS);
    expect(await rig.core(name).prune(rig.clock.now + INTERACTION_TOKEN_MS)).toBeNull();
    expect(rig.openKeys(name)).toEqual([]);
  });

  it("reads the asker in a server and in a direct message, and takes the name as people type it", async () => {
    const { name } = await makeAgent("verified");
    expect((await (await ask({ agent: `  ${name.toUpperCase()} `, inServer: false, userName: null })).response.json())).toEqual({ type: 5 });
    await rig.drain(name);
    expect(rig.api.sent[0]?.sender_name).toBe("ada");
  });

  it("cuts the asker's name to 64 characters and drops invisible ones", async () => {
    const { name } = await makeAgent("verified");
    await ask({ agent: name, userName: `A​da ${"x".repeat(100)}` });
    await rig.drain(name);
    const sent = rig.api.sent[0]?.sender_name ?? "";
    expect([...sent].length).toBeLessThanOrEqual(MAX_SENDER_NAME_CHARS);
    expect(sent.startsWith("Ada x")).toBe(true);
  });

  it("gives one identical reply, seen only by the asker, for every agent that is not taking questions", async () => {
    const stopped = await makeAgent("verified");
    await call("POST", `/internal/agents/${stopped.name}/stop`);
    const visitor = await makeAgent("verified");
    expect((await call("POST", `/internal/agents/${visitor.name}/level`, { body: { level: "visitor" } })).status).toBe(200);
    const off = await makeAgent("verified");
    await call("POST", `/internal/agents/${off.name}/level`, { body: { level: "off" } });
    const active = await makeAgent("verified");
    const answers: string[] = [];
    for (const shape of [
      { agent: "nobody-has-this-name" },
      { agent: "Not A Name!" },
      { agent: stopped.name },
      { agent: visitor.name },
      { agent: off.name },
      { agent: active.name, command: "help" },
      { agent: active.name, isBot: true },
      { agent: active.name, applicationId: "1300000000000000777" },
    ]) {
      const { response } = await ask(shape);
      expect(response.status).toBe(200);
      answers.push(await response.text());
    }
    expect(new Set(answers).size).toBe(1);
    expect(JSON.parse(answers[0] ?? "")).toEqual(REFUSAL);
    for (const agent of [stopped.name, visitor.name, off.name, active.name]) {
      if (rig.stores.has(agent)) {
        await rig.drain(agent);
        expect(rig.openKeys(agent)).toEqual([]);
      }
    }
    expect(rig.api.sent).toHaveLength(0);
  });

  it("takes a question sent twice once, and answers the repeat like an agent that is not taking questions", async () => {
    const { name } = await makeAgent("verified");
    const made = askOf({ agent: name });
    expect(await (await interact(made.body)).json()).toEqual({ type: 5 });
    expect(await (await interact(made.body)).json()).toEqual(REFUSAL);
    await rig.drain(name);
    expect(rig.api.sent).toHaveLength(1);
  });

  it("takes five questions a minute from one person and thirty from everyone, then asks them to wait", async () => {
    const { name } = await makeAgent("verified");
    const tooMany = { type: 4, data: { content: TOO_MANY_QUESTIONS, flags: 64, allowed_mentions: { parse: [] } } };
    const users = Array.from({ length: DISCORD_PER_AGENT_PER_MINUTE / DISCORD_PER_USER_PER_MINUTE }, (_, index) => `41000000000000000${10 + index}`);
    const [first = ""] = users;
    for (const user of users) {
      for (let index = 0; index < DISCORD_PER_USER_PER_MINUTE; index += 1) {
        expect(await (await ask({ agent: name, userId: user })).response.json()).toEqual({ type: 5 });
      }
      if (user === first) expect(await (await ask({ agent: name, userId: user })).response.json()).toEqual(tooMany);
    }
    expect(await (await ask({ agent: name, userId: "4100000000000000099" })).response.json()).toEqual(tooMany);
    await rig.drain(name);
    expect(rig.api.sent).toHaveLength(DISCORD_PER_AGENT_PER_MINUTE);
    rig.clock.now += 61_000;
    expect(await (await ask({ agent: name, userId: first })).response.json()).toEqual({ type: 5 });
  });

  it("forgets an off agent's open questions when the next question reaches it, and from the body's switch-off", async () => {
    const { name } = await makeAgent("verified");
    await ask({ agent: name });
    await ask({ agent: name });
    expect(rig.openKeys(name)).toHaveLength(2);
    await call("POST", `/internal/agents/${name}/level`, { body: { level: "off" } });
    expect(await (await ask({ agent: name })).response.json()).toEqual(REFUSAL);
    expect(rig.openKeys(name)).toEqual([]);
    expect([...rig.store(name).data.keys()].filter((key) => key.startsWith(DISCORD_OUTBOX_PREFIX))).toEqual([]);

    const other = await makeAgent("verified");
    await ask({ agent: other.name });
    await call("POST", `/internal/agents/${other.name}/level`, { body: { level: "off" } });
    expect(await forgetDiscordOfOffAgent(env, other.name, rig.deps)).toBe(1);
    expect(await forgetDiscordOfOffAgent(env, other.name, rig.deps)).toBe(0);
    rig.configured = false;
    expect(await forgetDiscordOfOffAgent(env, other.name, rig.deps)).toBe(0);
  });

  it("tells the asker when the question is dropped before the API has it", async () => {
    const stopped = await makeAgent("verified");
    const { ask: first } = await ask({ agent: stopped.name });
    await call("POST", `/internal/agents/${stopped.name}/stop`);
    await rig.drain(stopped.name);
    expect(rig.api.sent).toHaveLength(0);
    expect(rig.discord.edits).toEqual([{ applicationId: APP_ID, token: first.token, message: { content: NOT_TAKING_QUESTIONS, button: null } }]);
    expect(rig.openKeys(stopped.name)).toEqual([]);

    const refused = await makeAgent("verified");
    const { ask: second } = await ask({ agent: refused.name });
    rig.api.statuses.push(400);
    await rig.drain(refused.name);
    expect(rig.discord.edits.at(-1)).toEqual({ applicationId: APP_ID, token: second.token, message: { content: COULD_NOT_ANSWER, button: null } });
  });

  it("tries the API again later rather than telling the asker anything while it may still answer", async () => {
    const { name } = await makeAgent("verified");
    await ask({ agent: name });
    rig.api.statuses.push(503);
    expect(await rig.drain(name)).toBe(rig.clock.now + (OUTBOX_RETRY_DELAYS_MS[0] ?? 0));
    expect(rig.discord.edits).toHaveLength(0);
    rig.clock.now += OUTBOX_RETRY_DELAYS_MS[0] ?? 0;
    expect(await rig.drain(name)).toBeNull();
    expect(rig.api.sent).toHaveLength(2);
  });

  it("hands on at once a question that arrives while the alarm is sending another, not when that one's token runs out", async () => {
    const { name } = await makeAgent("verified");
    const { ask: first } = await ask({ agent: name });
    const store = rig.store(name);
    const core = rig.core(name);
    const alarmRun = (): Promise<void> => runChannelAlarm(store, [() => core.prune(rig.clock.now), () => rig.drain(name)]);
    // The alarm fired: while its handler runs, getAlarm() answers null until something sets one.
    store.alarm = null;
    let answerApi = (): void => undefined;
    rig.api.held = new Promise((resolve) => {
      answerApi = resolve;
    });
    const running = alarmRun();
    await vi.waitFor(() => expect(rig.api.sent).toHaveLength(1));
    const { ask: second, response } = await ask({ agent: name });
    expect(await response.json()).toEqual({ type: 5 });
    answerApi();
    await running;
    expect(store.alarm).toBe(rig.clock.now);

    rig.api.held = null;
    store.alarm = null;
    await alarmRun();
    expect(rig.api.sent.map((event) => event.message_id)).toEqual([first.id, second.id]);
    // Only the two tokens are left, so the alarm comes back when they run out.
    expect(store.alarm).toBe(rig.clock.now + INTERACTION_TOKEN_MS);
  });

  it("reads only what an /ask carries, and lower-cases the name", () => {
    const made = askOf({ agent: " Ada-Helper ", question: "Hi\u0000 there" });
    const read = readAsk(made.body, APP_ID);
    if (typeof read === "string") throw new Error(`unread: ${read}`);
    expect(read.agent).toBe("ada-helper");
    expect(read.ask.question).toBe("Hi there");
    expect(readAsk({ ...made.body, token: "has/a/slash/in/it/0123456789" }, APP_ID)).toBe("unreadable");
    expect(readAsk({ ...made.body, id: "012" }, APP_ID)).toBe("unreadable");
    expect(readAsk(askOf({ agent: "ada", question: "   " }).body, APP_ID)).toBe("unreadable");
  });
});

// ---- Delivering an answer ----

describe("delivering an answer", () => {
  async function asked(): Promise<{ readonly name: string; readonly ask: Ask }> {
    const { name } = await makeAgent("verified");
    const { ask: made } = await ask({ agent: name });
    await rig.drain(name);
    return { name, ask: made };
  }

  it("edits the deferred response with the answer and a link to the agent's page, then forgets the token", async () => {
    const { name, ask: made } = await asked();
    const response = await deliver(name, { conversation: made.id, text: "  Here is what I do.  ", reply_to: made.id });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ name, sent: true, parts: 1 });
    expect(rig.discord.edits).toEqual([
      {
        applicationId: APP_ID,
        token: made.token,
        message: { content: "Here is what I do.", button: { label: `${name}.playdeck.co`, url: `https://${name}.playdeck.co/` } },
      },
    ]);
    expect(rig.openKeys(name)).toEqual([]);
    const again = await deliver(name, { conversation: made.id, text: "Once more" });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "conversation_unknown" });
    expect(rig.discord.edits).toHaveLength(1);
  });

  it("answers 409 conversation_unknown once the fifteen minutes are over, and for a question never asked", async () => {
    const { name, ask: made } = await asked();
    rig.clock.now += INTERACTION_TOKEN_MS;
    expect((await deliver(name, { conversation: made.id, text: "Late" })).status).toBe(409);
    expect(rig.openKeys(name)).toEqual([]);
    expect((await deliver(name, { conversation: snowflake(), text: "Never asked" })).status).toBe(409);
    expect(rig.discord.edits).toHaveLength(0);
  });

  it("cuts a long answer to what Discord takes", async () => {
    const { name, ask: made } = await asked();
    expect((await deliver(name, { conversation: made.id, text: "word ".repeat(1_000) })).status).toBe(200);
    const content = rig.discord.edits[0]?.message.content ?? "";
    expect(content.length).toBeLessThanOrEqual(DISCORD_CONTENT_UNITS);
    expect(content.endsWith("…")).toBe(true);
    expect(cutContent(`${"a".repeat(DISCORD_CONTENT_UNITS - 2)}\u{1F600}${"b".repeat(10)}`).length).toBeLessThanOrEqual(DISCORD_CONTENT_UNITS);
  });

  it("reads Discord's refusals: a gone token is forgotten, a rate limit says when, anything else is a 502 or 503", async () => {
    const { name, ask: made } = await asked();
    rig.discord.answers.push({ ok: false, kind: "refused", status: 429, code: null, retryAfterMs: 1_500 });
    const limited = await deliver(name, { conversation: made.id, text: "Hi" });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("2");
    expect(await limited.json()).toEqual({ error: "discord_rate_limited", retry_after_ms: 1_500, parts_sent: 0 });
    rig.discord.answers.push({ ok: false, kind: "refused", status: 500, code: null, retryAfterMs: null });
    expect((await deliver(name, { conversation: made.id, text: "Hi" })).status).toBe(502);
    rig.discord.answers.push({ ok: false, kind: "unavailable", reason: "timeout" });
    expect((await deliver(name, { conversation: made.id, text: "Hi" })).status).toBe(503);
    expect(rig.openKeys(name)).toHaveLength(1);
    rig.discord.answers.push({ ok: false, kind: "refused", status: 404, code: 10015, retryAfterMs: null });
    expect((await deliver(name, { conversation: made.id, text: "Hi" })).status).toBe(409);
    expect(rig.openKeys(name)).toEqual([]);
  });

  it("refuses a delivery it would not send, and one for an agent that is stopped, off, below verified or unknown", async () => {
    const { name, ask: made } = await asked();
    for (const [body, error] of [
      [{ conversation: "abc", text: "Hi" }, "conversation_invalid"],
      [{ conversation: made.id, text: "   " }, "text_invalid"],
      [{ conversation: made.id, text: "a\u0000b" }, "text_invalid"],
      [{ conversation: made.id, text: "a".repeat(MAX_DELIVER_UNITS + 1) }, "text_too_long"],
      [{ conversation: made.id, text: "Hi", reply_to: "x" }, "reply_to_invalid"],
    ] as const) {
      const response = await deliver(name, body);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error });
    }
    await setLevelSource(name, { ok: true, level: "visitor" });
    await call("POST", `/internal/agents/${name}/level`, { body: { level: "visitor" } });
    expect((await deliver(name, { conversation: made.id, text: "Hi" })).status).toBe(403);
    await call("POST", `/internal/agents/${name}/level`, { body: { level: "verified" } });
    await setLevelSource(name, { ok: true, level: "verified" });
    await call("POST", `/internal/agents/${name}/stop`);
    expect((await deliver(name, { conversation: made.id, text: "Hi" })).status).toBe(423);
    await call("POST", `/internal/agents/${name}/level`, { body: { level: "off" } });
    expect((await deliver(name, { conversation: made.id, text: "Hi" })).status).toBe(410);
    expect((await deliver("nobody-has-this-name", { conversation: made.id, text: "Hi" })).status).toBe(404);
    rig.configured = false;
    const other = await makeAgent("verified");
    expect((await deliver(other.name, { conversation: made.id, text: "Hi" })).status).toBe(503);
    expect(rig.discord.edits).toHaveLength(0);
  });
});

// ---- Status and the command ----

describe("status and the /ask command", () => {
  it("says how people ask and where the application is added, never a token", async () => {
    const { name } = await makeAgent("verified");
    const response = await status(name);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      name,
      available: true,
      command: "/ask",
      install_url: `https://discord.com/oauth2/authorize?client_id=${APP_ID}&scope=applications.commands&integration_type=0`,
    });
    expect(installUrl(APP_ID)).toContain(`client_id=${APP_ID}`);
    expect((await status("nobody-has-this-name")).status).toBe(404);
    rig.configured = false;
    expect((await status(name)).status).toBe(503);
  });

  it("registers /ask once, with the agent and the question as its two options", async () => {
    const response = await route(rig.handlers.discordCommands, "POST", "/internal/discord/commands");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ registered: true, commands: ["/ask"] });
    expect(rig.discord.puts).toEqual([{ applicationId: APP_ID, botToken: BOT_TOKEN, commands: [ASK_COMMAND_DEFINITION] }]);
    const options = ASK_COMMAND_DEFINITION.options.map((option) => [option.name, option.required, option.max_length]);
    expect(options).toEqual([
      ["agent", true, 30],
      ["question", true, MAX_QUESTION_CHARS],
    ]);

    rig.discord.answers.push({ ok: false, kind: "refused", status: 403, code: 50001, retryAfterMs: null });
    const refused = await route(rig.handlers.discordCommands, "POST", "/internal/discord/commands");
    expect(refused.status).toBe(502);
    expect(await refused.json()).toEqual({ error: "discord_refused", status: 403 });
    rig.botToken = undefined;
    expect((await route(rig.handlers.discordCommands, "POST", "/internal/discord/commands")).status).toBe(503);
  });
});

// ---- The calls to Discord, with fetch stood in for ----

describe("the calls to Discord", () => {
  it("edits the response with no mentions allowed and the page as a link button", async () => {
    const fetched: Request[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      fetched.push(new Request(input, init));
      return new Response(null, { status: 200 });
    });
    const token = `aW50ZXJhY3Rpb246${"a".repeat(40)}`;
    const reply = await fetchDiscordApi.editOriginal(APP_ID, token, { content: "@everyone hi", button: { label: "ada.playdeck.co", url: "https://ada.playdeck.co/" } });
    expect(reply).toEqual({ ok: true, status: 200 });
    const [sent] = fetched;
    if (sent === undefined) throw new Error("nothing was fetched");
    expect(sent.method).toBe("PATCH");
    expect(sent.url).toBe(`https://discord.com/api/v10/webhooks/${APP_ID}/${token}/messages/@original`);
    expect(sent.headers.get("Authorization")).toBeNull();
    expect(await sent.json()).toEqual({
      content: "@everyone hi",
      allowed_mentions: { parse: [] },
      components: [{ type: 1, components: [{ type: 2, style: 5, label: "ada.playdeck.co", url: "https://ada.playdeck.co/" }] }],
    });
    expect(await fetchDiscordApi.editOriginal(APP_ID, "a/../../b", { content: "x", button: null })).toEqual({ ok: false, kind: "unavailable", reason: "input_invalid" });
    expect(fetched).toHaveLength(1);
  });

  it("registers commands with the bot token, and reads a rate limit's wait", async () => {
    const fetched: Request[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      fetched.push(new Request(input, init));
      return new Response(null, { status: 200 });
    });
    await fetchDiscordApi.putGlobalCommands(APP_ID, BOT_TOKEN, [ASK_COMMAND_DEFINITION]);
    expect(fetched[0]?.method).toBe("PUT");
    expect(fetched[0]?.headers.get("Authorization")).toBe(`Bot ${BOT_TOKEN}`);
    const limited = await readDiscordReply(Response.json({ message: "You are being rate limited.", retry_after: 0.25, global: false }, { status: 429 }));
    expect(limited).toEqual({ ok: false, kind: "refused", status: 429, code: null, retryAfterMs: 250 });
  });
});
