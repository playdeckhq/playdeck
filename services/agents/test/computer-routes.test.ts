import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { AgentBody } from "../src/body";
import { DAILY_CAPS } from "../src/caps";
import { ROUTES } from "../src/routes";
import { STREAM_CAP_CHARS, STREAM_KEPT_MS, type AgentComputer } from "../src/computer";
import { attachFake, computerStorage, computerStub, finishHanging, releaseHeld, type FakeComputer } from "./fake-container";
import { bodyStub, call, directoryState, invite, makeAgent, readJson, setLevelSource, uniqueName, uniqueUser, until } from "./helpers";

/*
 * The computer's six internal routes (plan 4.4): keys, names, validation, and the body's guard in front of each. The
 * scenarios inside the computer itself are in computer.test.ts.
 */

type Method = "GET" | "POST";

interface ComputerRoute {
  readonly method: Method;
  readonly path: string;
  /** A body this route accepts, so a refusal can only come from what the test changes. */
  readonly body?: unknown;
  /** The route table's path after computer/, when it has a parameter. */
  readonly pattern?: string;
}

const COMPUTER_ROUTES: readonly ComputerRoute[] = [
  { method: "POST", path: "exec", body: { cmd: "echo hi" } },
  { method: "GET", path: "status" },
  { method: "POST", path: "save" },
  { method: "POST", path: "stop" },
  { method: "POST", path: "mode", body: { mode: "packages" } },
  { method: "GET", path: "sessions" },
  { method: "GET", path: "output/stream-0001", pattern: "output/:stream_id" },
];

/* The route's own limit (src/computer-handlers.ts MAX_CMD_BYTES): the S0 limit on one command. */
const MAX_CMD_BYTES = 64 * 1024;

const WRONG_KEY = "k".repeat(48);

function computerCall(name: string, route: ComputerRoute, options: { key?: string | null; body?: unknown } = {}): Promise<Response> {
  const body = "body" in options ? options.body : route.body;
  const key = options.key === undefined ? {} : { key: options.key };
  return call(route.method, `/internal/agents/${name}/computer/${route.path}`, { ...key, ...(body === undefined ? {} : { body }) });
}

function exec(name: string, body: unknown): Promise<Response> {
  return call("POST", `/internal/agents/${name}/computer/exec`, { body });
}

function setMode(name: string, mode: unknown): Promise<Response> {
  return call("POST", `/internal/agents/${name}/computer/mode`, { body: { mode } });
}

function pushLevel(name: string, level: string): Promise<Response> {
  return call("POST", `/internal/agents/${name}/level`, { body: { level } });
}

async function status(name: string): Promise<Record<string, unknown>> {
  const response = await call("GET", `/internal/agents/${name}/computer/status`);
  expect(response.status).toBe(200);
  return readJson(response);
}

async function sessions(name: string, query = ""): Promise<Array<Record<string, unknown>>> {
  const response = await call("GET", `/internal/agents/${name}/computer/sessions${query}`);
  expect(response.status).toBe(200);
  const commands = (await readJson(response))["commands"];
  if (!Array.isArray(commands)) throw new Error("sessions has no commands list");
  return commands.map((command: unknown) => (typeof command === "object" && command !== null ? Object.fromEntries(Object.entries(command)) : {}));
}

async function expectRefusal(response: Response, status: number, error: string): Promise<void> {
  expect(response.status).toBe(status);
  expect(await readJson(response)).toMatchObject({ error });
}

async function withFake(level: "verified" | "facts" = "facts"): Promise<{ name: string; userId: string; fake: FakeComputer }> {
  const agent = await makeAgent(level);
  return { ...agent, fake: await attachFake(agent.name) };
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A directory row left at 'creating', as a create leaves it when it fails after its claim. */
async function halfMade(): Promise<string> {
  const name = uniqueName();
  const userId = uniqueUser();
  await invite(userId);
  const at = new Date().toISOString();
  await env.DIRECTORY.prepare("INSERT INTO agents (name, user_id, state, created_at, updated_at) VALUES (?1, ?2, 'creating', ?3, ?3)")
    .bind(name, userId, at)
    .run();
  return name;
}

describe("who may call the computer routes", () => {
  it("are internal routes, none of them public", () => {
    const computerRoutes = ROUTES.filter((route) => route.path.includes("/computer"));
    expect(computerRoutes.map((route) => `${route.method} ${route.path}`).sort()).toEqual(
      COMPUTER_ROUTES.map((route) => `${route.method} /internal/agents/:name/computer/${route.pattern ?? route.path}`).sort(),
    );
    for (const route of computerRoutes) expect(route.access).toBe("internal");
  });

  it.each(COMPUTER_ROUTES)("$method computer/$path answers 401 with no key or a wrong one, and starts nothing", async (route) => {
    const { name, fake } = await withFake();
    for (const key of [null, WRONG_KEY]) {
      const response = await computerCall(name, route, { key });
      expect(response.status).toBe(401);
      expect(await readJson(response)).toEqual({ error: "unauthorized" });
    }
    expect(fake.starts).toHaveLength(0);
  });

  it.each(COMPUTER_ROUTES)("$method computer/$path is an empty 404 for an unknown name and 409 for a half-made agent", async (route) => {
    const unknown = await computerCall(uniqueName(), route);
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).toBe("");
    await expectRefusal(await computerCall(await halfMade(), route), 409, "not_ready");
  });

  it("no public path reaches the computer", async () => {
    const { name } = await makeAgent();
    for (const path of [`/a/${name}/computer/exec`, `/a/${name}/computer/status`, `/agents/agent-body/${name}/computer/exec`]) {
      expect((await call("POST", path, { key: null, body: { cmd: "echo hi" } })).status).toBe(404);
      expect((await call("GET", path, { key: null })).status).toBe(404);
    }
  });
});

describe("what the routes accept", () => {
  it("refuses a missing, blank, non-text, NUL-holding or too long command, before the computer starts", async () => {
    const { name, fake } = await withFake();
    for (const body of [{}, { cmd: "" }, { cmd: "  \n" }, { cmd: 5 }, { cmd: ["echo", "hi"] }, { cmd: "echo a\0b" }, { cmd: "a".repeat(MAX_CMD_BYTES + 1) }]) {
      await expectRefusal(await exec(name, body), 400, "cmd_invalid");
    }
    // A multi-byte character counts by its UTF-8 bytes, as the computer sees it.
    await expectRefusal(await exec(name, { cmd: `echo ${"é".repeat(MAX_CMD_BYTES / 2)}` }), 400, "cmd_invalid");
    await expectRefusal(await exec(name, { cmd: "a".repeat(100 * 1024) }), 413, "body_too_large");
    expect((await exec(name, "not json")).status).toBe(400);
    expect(fake.starts).toHaveLength(0);
    expect(await sessions(name)).toEqual([]);
  });

  it("takes a command of exactly 64 KiB", async () => {
    const { name, fake } = await withFake();
    const cmd = `echo ${"a".repeat(MAX_CMD_BYTES - 5)}`;
    expect((await exec(name, { cmd })).status).toBe(200);
    expect(fake.commandExecs.at(-1)?.cmd).toBe(cmd);
  });

  it("refuses a time limit that is not a whole number of seconds from 1 to 300, and defaults to 120", async () => {
    const { name, fake } = await withFake();
    for (const timeout of [0, -1, 301, 1.5, "10", null, Number.MAX_SAFE_INTEGER + 2]) {
      await expectRefusal(await exec(name, { cmd: "echo hi", timeout_sec: timeout }), 400, "timeout_invalid");
    }
    expect(fake.starts).toHaveLength(0);
    expect(await readJson(await exec(name, { cmd: "echo hi", timeout_sec: 300 }))).toMatchObject({ timeout_sec: 300 });
    expect(await readJson(await exec(name, { cmd: "echo hi" }))).toMatchObject({ timeout_sec: 120 });
    expect(fake.commandExecs.map((execCall) => execCall.timeoutSec)).toEqual([300, 120]);
  });

  it("refuses an unknown network mode", async () => {
    const { name } = await withFake();
    for (const mode of ["Open", "web", "", null, 1, undefined]) await expectRefusal(await setMode(name, mode), 400, "mode_invalid");
    expect(await status(name)).toMatchObject({ mode: "packages" });
  });

  it("refuses a sessions limit that is not a whole number from 1 to 100", async () => {
    const { name } = await withFake();
    for (const limit of ["0", "101", "abc", "01", "-1", "1.5", "", "1e2", " 5"]) {
      await expectRefusal(await call("GET", `/internal/agents/${name}/computer/sessions?limit=${encodeURIComponent(limit)}`), 400, "limit_invalid");
    }
    expect(await sessions(name, "?limit=100")).toEqual([]);
  });
});

describe("the level each route needs", () => {
  it("below a verified owner: no command, no save, no open web; status, stop and a lower mode still answer", async () => {
    const { name, fake } = await withFake("verified");
    await setLevelSource(name, { ok: true, level: "visitor" });
    await expectRefusal(await exec(name, { cmd: "echo hi" }), 403, "level");
    await expectRefusal(await call("POST", `/internal/agents/${name}/computer/save`), 403, "level");
    await expectRefusal(await setMode(name, "open"), 403, "level");
    expect(await readJson(await setMode(name, "off"))).toEqual({ name, mode: "off" });
    expect(await readJson(await call("POST", `/internal/agents/${name}/computer/stop`))).toEqual({ name, computer: "not_running" });
    expect(await status(name)).toMatchObject({ state: "active", level: "visitor", mode: "off", computer: { running: false } });
    expect(fake.starts).toHaveLength(0);
    expect(await sessions(name)).toEqual([]);
  });

  it("a level pushed below verified refuses the next command without asking the computer", async () => {
    const { name, fake } = await withFake();
    expect((await exec(name, { cmd: "echo hi" })).status).toBe(200);
    expect((await pushLevel(name, "visitor")).status).toBe(200);
    await setLevelSource(name, { ok: true, level: "visitor" });
    await expectRefusal(await exec(name, { cmd: "echo again" }), 403, "level");
    expect(fake.commandExecs).toHaveLength(1);
  });

  it("open mode needs facts: a verified owner is refused, a facts owner is let in", async () => {
    const { name } = await withFake("verified");
    await setLevelSource(name, { ok: true, level: "verified" });
    await expectRefusal(await setMode(name, "open"), 403, "level");
    expect(await status(name)).toMatchObject({ level: "verified", mode: "packages" });

    await setLevelSource(name, { ok: true, level: "facts" });
    expect(await readJson(await setMode(name, "open"))).toEqual({ name, mode: "open" });
    expect(await readJson(await exec(name, { cmd: "echo hi" }))).toMatchObject({ mode: "open" });
  });

  it("a failed re-check never lets a verified owner into open mode", async () => {
    const { name } = await withFake("verified");
    await setLevelSource(name, { ok: false, reason: "timeout" });
    await expectRefusal(await setMode(name, "open"), 403, "level");
  });

  it("a level that drops below facts in open mode moves the computer to packages before the next command", async () => {
    const { name } = await withFake("facts");
    await setLevelSource(name, { ok: true, level: "facts" });
    expect((await setMode(name, "open")).status).toBe(200);
    const body = await bodyStub(name);
    expect(await body.admitOutbound({ method: "GET", url: "https://example.com/", contentType: null })).toMatchObject({ allowed: true });

    await setLevelSource(name, { ok: true, level: "verified" });
    expect(await readJson(await exec(name, { cmd: "echo hi" }))).toMatchObject({ mode: "packages" });
    expect(await status(name)).toMatchObject({ level: "verified", mode: "packages" });
    expect(await body.admitOutbound({ method: "GET", url: "https://example.com/", contentType: null })).toMatchObject({
      allowed: false,
      status: 403,
    });
  });

  it("a re-check that fails in open mode moves the computer to packages before the command runs", async () => {
    const { name, fake } = await withFake("facts");
    await setLevelSource(name, { ok: true, level: "facts" });
    expect((await setMode(name, "open")).status).toBe(200);
    const body = await bodyStub(name);

    // The API cannot be read: the stored level still runs the command, but cannot vouch for facts.
    await setLevelSource(name, { ok: false, reason: "timeout" });
    fake.launchGate.isHolding = true;
    const running = exec(name, { cmd: "echo hi" });
    await until(() => fake.launchGate.waiting === 1, "the held launch");
    expect(await status(name)).toMatchObject({ level: "facts", mode: "packages" });
    expect(await body.admitOutbound({ method: "GET", url: "https://example.com/", contentType: null })).toMatchObject({
      allowed: false,
      status: 403,
    });
    await releaseHeld(name, fake.launchGate);
    expect(await readJson(await running)).toMatchObject({ exit_code: 0, mode: "packages" });
  });

  it("a level the API pushes below facts moves an open computer to packages at once", async () => {
    const { name } = await withFake("facts");
    await setLevelSource(name, { ok: true, level: "facts" });
    expect((await setMode(name, "open")).status).toBe(200);
    expect((await pushLevel(name, "verified")).status).toBe(200);
    expect(await status(name)).toMatchObject({ level: "verified", mode: "packages" });
  });
});

describe("Stop now and off", () => {
  it("while stopped: no command, save or open web (423); stop, status, sessions and a lower mode answer", async () => {
    const { name, fake } = await withFake();
    expect((await exec(name, { cmd: "echo hi" })).status).toBe(200);
    expect((await call("POST", `/internal/agents/${name}/stop`)).status).toBe(200);

    await expectRefusal(await exec(name, { cmd: "echo again" }), 423, "stopped");
    await expectRefusal(await call("POST", `/internal/agents/${name}/computer/save`), 423, "stopped");
    await expectRefusal(await setMode(name, "open"), 423, "stopped");
    expect(await readJson(await setMode(name, "packages"))).toEqual({ name, mode: "packages" });
    const stop = await readJson(await call("POST", `/internal/agents/${name}/computer/stop`));
    expect(["stopping", "not_running"]).toContain(stop["computer"]);
    expect(await status(name)).toMatchObject({ state: "stopped" });
    expect(await sessions(name)).toHaveLength(1);
    expect(fake.commandExecs).toHaveLength(1);
  });

  it("the computer's own stop saves and stops without stopping the agent, at any level", async () => {
    const { name, fake } = await withFake();
    expect((await exec(name, { cmd: "write notes.txt kept" })).status).toBe(200);
    expect(await readJson(await call("POST", `/internal/agents/${name}/computer/stop`))).toEqual({ name, computer: "stopping" });
    // The stop finishes in the computer's alarm; run it now if the runtime has not yet.
    await runDurableObjectAlarm(computerStub(name));
    expect(fake.running).toBe(false);
    expect(fake.destroys).toEqual(["stop"]);
    expect(await status(name)).toMatchObject({ state: "active", computer: { running: false, last_save: { reason: "stop" } } });
    expect(await readJson(await exec(name, { cmd: "cat notes.txt" }))).toMatchObject({ stdout: "kept" });
  });

  it("off destroys the computer without a save, and every computer route but status and sessions answers 410", async () => {
    const { name, fake } = await withFake();
    expect((await exec(name, { cmd: "write unsaved.txt gone" })).status).toBe(200);
    expect((await pushLevel(name, "off")).status).toBe(200);

    expect(fake.destroys).toEqual(["off"]);
    expect(fake.archives.size).toBe(0);
    expect(fake.log).not.toContain("backup");
    await expectRefusal(await exec(name, { cmd: "echo hi" }), 410, "off");
    await expectRefusal(await call("POST", `/internal/agents/${name}/computer/save`), 410, "off");
    await expectRefusal(await call("POST", `/internal/agents/${name}/computer/stop`), 410, "off");
    for (const mode of ["off", "packages", "open"]) await expectRefusal(await setMode(name, mode), 410, "off");
    expect(await status(name)).toMatchObject({ state: "off", level: "off", computer: { off: true, running: false } });
    expect(await sessions(name)).toHaveLength(1);
    expect(fake.starts).toHaveLength(1);
    expect(await directoryState(name)).toBe("off");
  });
});

describe("computer seconds cap", () => {
  it("answers 429 with the cap's numbers and Retry-After once today's seconds are used, and starts nothing", async () => {
    const { name, fake } = await withFake();
    expect(await (await bodyStub(name)).addUsage("computer_seconds", DAILY_CAPS.computer_seconds)).toMatchObject({ ok: true });

    const response = await exec(name, { cmd: "echo hi" });
    expect(response.status).toBe(429);
    const body = await readJson(response);
    expect(body).toMatchObject({
      error: "cap",
      kind: "computer_seconds",
      used: DAILY_CAPS.computer_seconds,
      cap: DAILY_CAPS.computer_seconds,
      remaining: 0,
    });
    expect(body["day"]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const retryAfter = Number(response.headers.get("Retry-After"));
    expect(Number.isSafeInteger(retryAfter) && retryAfter > 0 && retryAfter <= 86_400).toBe(true);
    expect(fake.starts).toHaveLength(0);
    expect(await sessions(name)).toEqual([]);
  });
});

describe("sessions", () => {
  it("lists when, how long, how it ended and the command's SHA-256, newest first; never the command or its output", async () => {
    const { name } = await withFake();
    const secret = `secret-${crypto.randomUUID()}`;
    const cmd = `echo ${secret}`;
    const ran = await readJson(await exec(name, { cmd }));
    expect(ran).toMatchObject({ stdout: `${secret}\n`, cmd_sha256: await sha256Hex(cmd) });
    expect((await exec(name, { cmd: "exit 3" })).status).toBe(200);

    const response = await call("GET", `/internal/agents/${name}/computer/sessions`);
    const text = await response.text();
    expect(text).not.toContain(secret);
    const listed = await sessions(name);
    expect(listed.map((command) => command["exit_code"])).toEqual([3, 0]);
    expect(Object.keys(listed[1] ?? {}).sort()).toEqual(
      ["bytes_out", "charged_seconds", "cmd_sha256", "exit_code", "ms", "session_started_at", "started_at", "status"].sort(),
    );
    expect(listed[1]).toMatchObject({ cmd_sha256: await sha256Hex(cmd), bytes_out: secret.length + 1, status: "done", charged_seconds: 1 });
    expect(await sessions(name, "?limit=1")).toHaveLength(1);
  });

  it("keeps neither the command nor its output in the body's or the computer's storage", async () => {
    const { name } = await withFake();
    const secret = `secret-${crypto.randomUUID()}`;
    expect((await exec(name, { cmd: `echo ${secret}` })).status).toBe(200);

    const bodyRows = await runInDurableObject(await bodyStub(name), async (_body: AgentBody, state) => {
      // Every table of the body, plus its key-value store, which lives in the runtime's own _cf_ tables (not readable
      // by SQL, so read through the storage API).
      const tables = state.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 4) != '_cf_'")
        .toArray()
        .map((row) => String(row["name"]));
      const rows = tables.map((table) => state.storage.sql.exec(`SELECT * FROM "${table}"`).toArray());
      return JSON.stringify([rows, [...(await state.storage.list()).entries()]]);
    });
    expect(bodyRows).toContain(await sha256Hex(`echo ${secret}`));
    expect(bodyRows).not.toContain(secret);
    const computerValues = await computerStorage(name, async (storage) => JSON.stringify([...(await storage.list()).entries()]));
    expect(computerValues).not.toContain(secret);
  });
});

describe("an off the body learns on a re-check reaches the directory", () => {
  it("destroys the computer without a save, marks the directory row off and frees the owner for a new agent", async () => {
    const { name, userId, fake } = await withFake();
    expect((await exec(name, { cmd: "write unsaved.txt gone" })).status).toBe(200);
    await setLevelSource(name, { ok: true, level: "off" });

    await expectRefusal(await exec(name, { cmd: "echo hi" }), 410, "off");
    expect(fake.destroys).toEqual(["off"]);
    expect(fake.archives.size).toBe(0);
    expect(await directoryState(name)).toBe("off");
    expect((await call("GET", `/internal/agents/by-user/${userId}`)).status).toBe(404);
    const second = await call("POST", "/internal/agents", { body: { user_id: userId, name: uniqueName(), level: "verified" } });
    expect(second.status).toBe(201);
  });

  it("marks the row off on any guard, not only a computer call", async () => {
    const { name } = await makeAgent("facts");
    const result = await runInDurableObject(await bodyStub(name), async (body: AgentBody) => {
      body.levelSource = { current: async () => ({ ok: true, level: "off" }) };
      return body.guard("mail_out");
    });
    expect(result).toMatchObject({ allowed: false, reason: "off" });
    expect(await directoryState(name)).toBe("off");
  });

  it("retries a directory write it still owes on the next guard", async () => {
    const { name } = await makeAgent("facts");
    // The state a failed D1 write leaves: the body off and the write owed, the directory row still active.
    await runInDurableObject(await bodyStub(name), (_body: AgentBody, state) => {
      state.storage.sql.exec("UPDATE body_state SET level = 'off', off = 1 WHERE id = 1");
      state.storage.sql.exec("INSERT INTO directory_off_pending (id, since) VALUES (1, ?)", Date.now());
    });
    expect(await directoryState(name)).toBe("active");

    expect(await (await bodyStub(name)).guard("computer_run")).toMatchObject({ allowed: false, reason: "off" });
    expect(await directoryState(name)).toBe("off");
    const owed = await runInDurableObject(await bodyStub(name), (_body: AgentBody, state) =>
      state.storage.sql.exec("SELECT COUNT(*) AS owed FROM directory_off_pending").one()["owed"],
    );
    expect(owed).toBe(0);
  });

  it("owes nothing when the API sends the off itself, since the API marks the row", async () => {
    const { name } = await makeAgent("facts");
    expect((await pushLevel(name, "off")).status).toBe(200);
    const owed = await runInDurableObject(await bodyStub(name), (_body: AgentBody, state) =>
      state.storage.sql.exec("SELECT COUNT(*) AS owed FROM directory_off_pending").one()["owed"],
    );
    expect(owed).toBe(0);
    expect(await directoryState(name)).toBe("off");
  });
});

describe("live output of a command", () => {
  async function output(name: string, streamId: string, from?: number | string): Promise<Record<string, unknown>> {
    const query = from === undefined ? "" : `?from=${from}`;
    const response = await call("GET", `/internal/agents/${name}/computer/output/${streamId}${query}`);
    expect(response.status).toBe(200);
    return readJson(response);
  }

  it("shows output while the command runs, from the offset asked, then says done; the exec answer is unchanged", async () => {
    const { name, fake } = await withFake();
    const running = exec(name, { cmd: "drip building step 1", stream_id: "stream-live-1" });
    await until(() => fake.runningCommands === 1, "the running command");
    const deadline = Date.now() + 2_000;
    while ((await output(name, "stream-live-1"))["text"] === "") {
      if (Date.now() > deadline) throw new Error("timed out waiting for the first output");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(await output(name, "stream-live-1")).toEqual({ text: "building step 1", next: 15, done: false });
    expect(await output(name, "stream-live-1", 9)).toEqual({ text: "step 1", next: 15, done: false });
    expect(await output(name, "stream-live-1", 15)).toEqual({ text: "", next: 15, done: false });

    await finishHanging(name, fake);
    const answer = await running;
    expect(answer.status).toBe(200);
    expect(await readJson(answer)).toMatchObject({ stdout: "building step 1", exit_code: 0 });
    expect(await output(name, "stream-live-1", 15)).toEqual({ text: "", next: 15, done: true });
  });

  it("keeps stderr beside stdout, and nothing for an exec without a stream id", async () => {
    const { name } = await withFake();
    expect((await exec(name, { cmd: "cat /missing", stream_id: "stream-err-01" })).status).toBe(200);
    expect(await output(name, "stream-err-01")).toEqual({ text: "cat: /missing: No such file", next: 27, done: true });
    expect((await exec(name, { cmd: "echo plain" })).status).toBe(200);
    expect(await output(name, "stream-none-1")).toEqual({ text: "", next: 0, done: false });
  });

  it("keeps at most the cap, and drops a stream two minutes after its command ended", async () => {
    const { name } = await withFake();
    expect((await exec(name, { cmd: `yes ${STREAM_CAP_CHARS + 500}`, stream_id: "stream-big-01" })).status).toBe(200);
    const kept = await output(name, "stream-big-01");
    expect(kept["next"]).toBe(STREAM_CAP_CHARS);
    expect(kept["done"]).toBe(true);

    const read = await runInDurableObject(computerStub(name), (computer: AgentComputer) => [
      computer.output("stream-big-01", 0, Date.now() + STREAM_KEPT_MS - 5_000).next,
      computer.output("stream-big-01", 0, Date.now() + STREAM_KEPT_MS + 5_000).next,
    ]);
    expect(read).toEqual([STREAM_CAP_CHARS, 0]);
    expect(await output(name, "stream-big-01")).toEqual({ text: "", next: 0, done: false });
  });

  it("refuses a malformed stream id or offset", async () => {
    const { name, fake } = await withFake();
    for (const streamId of ["short", "x".repeat(65), "has space", 42]) {
      await expectRefusal(await exec(name, { cmd: "echo hi", stream_id: streamId }), 400, "stream_id_invalid");
    }
    expect(fake.starts).toHaveLength(0);
    await expectRefusal(await call("GET", `/internal/agents/${name}/computer/output/bad!id!here`), 400, "stream_id_invalid");
    for (const from of ["-1", "1.5", "01", "abc", "1e3"]) {
      await expectRefusal(await call("GET", `/internal/agents/${name}/computer/output/stream-ok-01?from=${from}`), 400, "from_invalid");
    }
  });
});
