import { evictDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DAILY_CAPS } from "../src/caps";
import { OUTPUT_CAP_BYTES } from "../src/computer";
import { attachFake, computerStorage, computerStub, FakeComputer, finishHanging, releaseHeld } from "./fake-container";
import { bodyStub, call, makeAgent, readJson, until } from "./helpers";

/*
 * The S0 computer scenarios (services/agents-s0/scripts/measure.mjs) that a fake container can stand for, run through
 * the real routes, body and AgentComputer. Timings, the real time limit, the CA and R2 were measured on Cloudflare
 * (services/agents-s0/RESULTS.md) and are not claimed here.
 */

const MINUTE = 60_000;

function exec(name: string, cmd: string, timeoutSec?: number): Promise<Response> {
  const body = timeoutSec === undefined ? { cmd } : { cmd, timeout_sec: timeoutSec };
  return call("POST", `/internal/agents/${name}/computer/exec`, { body });
}

async function execJson(name: string, cmd: string, timeoutSec?: number): Promise<Record<string, unknown>> {
  const response = await exec(name, cmd, timeoutSec);
  expect(response.status).toBe(200);
  return readJson(response);
}

async function status(name: string): Promise<Record<string, unknown>> {
  return readJson(await call("GET", `/internal/agents/${name}/computer/status`));
}

async function computerStatus(name: string): Promise<Record<string, unknown>> {
  const computer = (await status(name))["computer"];
  if (typeof computer !== "object" || computer === null) throw new Error("status has no computer");
  return Object.fromEntries(Object.entries(computer));
}

async function computerSecondsUsed(name: string): Promise<number> {
  return (await (await bodyStub(name)).view())?.caps.computer_seconds.used ?? -1;
}

async function runAlarm(name: string): Promise<boolean> {
  return runDurableObjectAlarm(computerStub(name));
}

/** Like `until`, for a condition that has to ask the computer. */
async function untilAnswered(condition: () => Promise<boolean>, what: string, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function ready(): Promise<{ name: string; fake: FakeComputer }> {
  const { name } = await makeAgent();
  return { name, fake: await attachFake(name) };
}

describe("start and run", () => {
  it("starts on the first command, in the order the docs require, and runs it", async () => {
    const { name, fake } = await ready();
    const first = await execJson(name, "echo hello");
    expect(first).toMatchObject({ name, exit_code: 0, stdout: "hello\n", stderr: "", time_limit_hit: false, timeout_sec: 120 });

    // HTTPS intercept before start (the CA exists only then); the backup route before the HTTP catch-all.
    expect(fake.log.slice(0, 5)).toEqual(["intercept-https", "start", "backup-intercept", "intercept-http", "ready"]);
    expect(fake.starts).toEqual([
      { image: "registry.cloudflare.com/test/agent-computer@sha256:fake", instance: "standard-1", enableInternet: false },
    ]);
    expect(fake.inactivityTimeouts).toContain(5 * MINUTE);
    expect(fake.outboundProps.every((props) => props.agent === name)).toBe(true);

    await execJson(name, "echo again");
    expect(fake.starts).toHaveLength(1);
  });

  it("runs the command under timeout(1) as one argv entry, in /workspace, with only the CA settings in its environment", async () => {
    const { name, fake } = await ready();
    const cmd = `echo "quoted $HOME" ; rm -rf / --no-preserve-root`;
    await execJson(name, cmd, 7);
    const call = fake.commandExecs[0];
    expect(call?.argv).toEqual(["bash", "-lc", 'exec timeout --kill-after=5 7 bash -lc "$1"', "agent-exec", cmd]);
    expect(call?.options?.cwd).toBe("/workspace");
    expect(Object.keys(call?.options?.env ?? {}).sort()).toEqual(
      ["GIT_TERMINAL_PROMPT", "HOME", "LANG", "NODE_EXTRA_CA_CERTS", "PIP_CERT", "REQUESTS_CA_BUNDLE", "SSL_CERT_FILE"].sort(),
    );
  });

  it("keeps running commands when the entrypoint could not trust the CA, and says so", async () => {
    const { name, fake } = await ready();
    fake.ca = "missing";
    await execJson(name, "echo hi");
    expect((await computerStatus(name))["last_start"]).toMatchObject({ ca: "missing" });
  });

  it("reports a time limit hit (timeout exits 124)", async () => {
    const { name, fake } = await ready();
    const result = await execJson(name, "time-limit", 3);
    expect(result).toMatchObject({ exit_code: 124, time_limit_hit: true, deadline_exceeded: false, timeout_sec: 3 });
    expect(fake.commandExecs[0]?.timeoutSec).toBe(3);
  });

  it("keeps the first 64 KiB of output and counts the rest", async () => {
    const { name } = await ready();
    const result = await execJson(name, "yes 200000");
    expect(result["stdout"]).toBe("a".repeat(OUTPUT_CAP_BYTES));
    expect(result).toMatchObject({ stdout_bytes: 200_000, stdout_truncated: true, stderr_truncated: false });
  });

  it("passes the exit code and stderr through", async () => {
    const { name } = await ready();
    expect(await execJson(name, "cat missing.txt")).toMatchObject({ exit_code: 1, stderr: "cat: missing.txt: No such file" });
    expect(await execJson(name, "exit 3")).toMatchObject({ exit_code: 3 });
  });

  it("runs two commands at once and refuses a third with 429 busy, charging it nothing", async () => {
    const { name, fake } = await ready();
    await execJson(name, "echo warm");
    const hanging = [exec(name, "hang"), exec(name, "hang")];
    await until(() => fake.runningCommands === 2, "two running commands");
    const third = await exec(name, "echo third");
    expect(third.status).toBe(429);
    expect(await readJson(third)).toEqual({ error: "busy" });
    await finishHanging(name, fake);
    for (const response of await Promise.all(hanging)) expect(response.status).toBe(200);

    const sessions = await readJson(await call("GET", `/internal/agents/${name}/computer/sessions`));
    const commands = sessions["commands"];
    expect(Array.isArray(commands) ? commands.map((command: { status: string }) => command.status).sort() : null).toEqual(
      ["done", "done", "done", "refused"],
    );
    expect(await computerSecondsUsed(name)).toBe(3);
  });

  it("groups commands of one container session by its start time", async () => {
    const { name } = await ready();
    const first = await execJson(name, "echo one");
    const second = await execJson(name, "echo two");
    expect(first["session_started_at"]).toEqual(second["session_started_at"]);
    expect(typeof first["session_started_at"]).toBe("number");
  });
});

describe("files survive: save, stop and restore", () => {
  it("saves, stops without saving twice, and restores the same files on the next command", async () => {
    const { name, fake } = await ready();
    await execJson(name, "write notes.txt hello from before");
    const saved = await readJson(await call("POST", `/internal/agents/${name}/computer/save`));
    expect(saved).toMatchObject({ name, saved: { reason: "manual", bytes: 17 } });

    const stop = await call("POST", `/internal/agents/${name}/computer/stop`);
    expect(await readJson(stop)).toEqual({ name, computer: "stopping" });
    expect(await runAlarm(name)).toBe(true);
    expect(fake.running).toBe(false);
    expect(fake.destroys).toEqual(["stop"]);
    expect(fake.archives.size).toBe(1);

    expect(await execJson(name, "cat notes.txt")).toMatchObject({ exit_code: 0, stdout: "hello from before" });
    expect(fake.starts).toHaveLength(2);
    expect(fake.log.filter((step) => step === "restore")).toHaveLength(1);
    expect((await computerStatus(name))["last_start"]).toMatchObject({ restore_bytes: 17 });
  });

  it("a stop with unsaved work saves it first and deletes the archive it replaced", async () => {
    const { name, fake } = await ready();
    await execJson(name, "write a.txt one");
    await call("POST", `/internal/agents/${name}/computer/save`);
    await execJson(name, "write b.txt two");
    await call("POST", `/internal/agents/${name}/computer/stop`);
    await runAlarm(name);
    expect(fake.destroys).toEqual(["stop"]);
    expect((await computerStatus(name))["last_save"]).toMatchObject({ reason: "stop" });
    expect(fake.deletedArchives).toEqual(["archive-1"]);
    expect(await execJson(name, "cat b.txt")).toMatchObject({ stdout: "two" });
  });

  it("a computer that is not running has nothing to stop or save", async () => {
    const { name, fake } = await ready();
    expect(await readJson(await call("POST", `/internal/agents/${name}/computer/stop`))).toEqual({ name, computer: "not_running" });
    const save = await call("POST", `/internal/agents/${name}/computer/save`);
    expect(save.status).toBe(409);
    expect(await readJson(save)).toEqual({ error: "not_running" });
    expect(fake.starts).toHaveLength(0);
  });

  it("refuses a save while a command runs", async () => {
    const { name, fake } = await ready();
    await execJson(name, "echo warm");
    const hanging = exec(name, "hang");
    await until(() => fake.runningCommands === 1, "the running command");
    const save = await call("POST", `/internal/agents/${name}/computer/save`);
    expect(save.status).toBe(409);
    expect(await readJson(save)).toEqual({ error: "command_running" });
    await finishHanging(name, fake);
    expect((await hanging).status).toBe(200);
  });

  it("status never wakes the computer", async () => {
    const { name, fake } = await ready();
    expect(await computerStatus(name)).toMatchObject({ running: false, ready: false, off: false, backup: null });
    expect(fake.starts).toHaveLength(0);
  });

  it("a stop whose save keeps failing tries three times, then destroys without it", async () => {
    const { name, fake } = await ready();
    await execJson(name, "write a.txt unsaved");
    await call("POST", `/internal/agents/${name}/computer/stop`);
    fake.failBackups = 3;
    expect(await runAlarm(name)).toBe(true);
    expect(fake.running).toBe(true);
    expect(await runAlarm(name)).toBe(true);
    expect(fake.running).toBe(true);
    expect(await runAlarm(name)).toBe(true);
    expect(fake.running).toBe(false);
    expect(fake.destroys).toEqual(["stop-unsaved"]);
    expect(await computerStatus(name)).toMatchObject({ stopping: false, backup: null });
  });
});

describe("idle stop and checkpoints", () => {
  it("after 10 idle minutes saves first, then stops; the file written before sleep is there after wake", async () => {
    const { name, fake } = await ready();
    await execJson(name, "write diary.txt written before sleep");
    await computerStorage(name, (storage) => storage.put("lastActivity", Date.now() - 11 * MINUTE));
    expect(await runAlarm(name)).toBe(true);
    expect(fake.running).toBe(false);
    expect(fake.destroys).toEqual(["idle"]);
    expect((await computerStatus(name))["last_save"]).toMatchObject({ reason: "idle" });

    expect(await execJson(name, "cat diary.txt")).toMatchObject({ stdout: "written before sleep" });
  });

  it("an idle stop with nothing unsaved makes no new archive", async () => {
    const { name, fake } = await ready();
    await execJson(name, "write a.txt x");
    await call("POST", `/internal/agents/${name}/computer/save`);
    await computerStorage(name, (storage) => storage.put("lastActivity", Date.now() - 11 * MINUTE));
    await runAlarm(name);
    expect(fake.destroys).toEqual(["idle"]);
    expect(fake.archives.size).toBe(1);
  });

  it("saves a checkpoint every 15 minutes while in use, and keeps running", async () => {
    const { name, fake } = await ready();
    await execJson(name, "write a.txt in use");
    await computerStorage(name, (storage) => storage.put("savedAt", Date.now() - 16 * MINUTE));
    expect(await runAlarm(name)).toBe(true);
    expect(fake.running).toBe(true);
    expect((await computerStatus(name))["last_save"]).toMatchObject({ reason: "checkpoint" });
    expect(await computerStorage(name, (storage) => storage.getAlarm())).not.toBeNull();
  });

  it("a check while busy or recently used and saved changes nothing", async () => {
    const { name, fake } = await ready();
    await execJson(name, "echo hi");
    await runAlarm(name);
    expect(fake.running).toBe(true);
    expect(fake.archives.size).toBe(0);
  });

  it("discards a container whose restore never finished instead of saving it over the good archive", async () => {
    const { name, fake } = await ready();
    await execJson(name, "write good.txt the only good copy");
    await call("POST", `/internal/agents/${name}/computer/save`);
    // The object restarts while the container keeps running, as if it died mid-boot.
    await evictDurableObject(computerStub(name));
    await attachFake(name, fake);
    await computerStorage(name, async (storage) => {
      await storage.put("booting", true);
      await storage.put("commandCount", 99);
      await storage.setAlarm(Date.now());
    });
    expect(await runAlarm(name)).toBe(true);
    expect(fake.destroys).toEqual(["boot-interrupted"]);
    expect([...fake.archives.keys()]).toEqual(["archive-1"]);
    expect(await execJson(name, "cat good.txt")).toMatchObject({ stdout: "the only good copy" });
  });

  it("adopts a running container after a restart: its intercepts and alarm come back, nothing starts again", async () => {
    const { name, fake } = await ready();
    const first = await execJson(name, "write notes.txt kept in the running container");
    // The object restarts while the container keeps running. Its intercepts and alarm went with the old instance.
    await evictDurableObject(computerStub(name));
    await attachFake(name, fake);
    await computerStorage(name, (storage) => storage.deleteAlarm());
    const stepsBefore = fake.log.length;
    const propsBefore = fake.outboundProps.length;

    const second = await execJson(name, "cat notes.txt");
    expect(second).toMatchObject({ stdout: "kept in the running container", session_started_at: first["session_started_at"] });
    // The backup route before the HTTP catch-all, as at a start.
    expect(fake.log.slice(stepsBefore)).toEqual(["backup-intercept", "intercept-https", "intercept-http"]);
    expect(fake.outboundProps.slice(propsBefore)).toEqual([{ agent: name }, { agent: name }]);
    expect(fake.starts).toHaveLength(1);
    expect(fake.destroys).toEqual([]);
    expect(await computerStorage(name, (storage) => storage.getAlarm())).not.toBeNull();
  });

  it("a command that arrives during the idle save keeps the container: the idle stop does not destroy it", async () => {
    const { name, fake } = await ready();
    await execJson(name, "write diary.txt unsaved");
    await computerStorage(name, (storage) => storage.put("lastActivity", Date.now() - 11 * MINUTE));
    fake.backupGate.isHolding = true;
    const alarm = runAlarm(name);
    await until(() => fake.backupGate.waiting === 1, "the idle save");
    const late = exec(name, "echo arrived during the save");
    await untilAnswered(async () => (await computerStatus(name))["running_commands"] === 1, "the command waiting for the save");

    await releaseHeld(name, fake.backupGate);
    expect(await alarm).toBe(true);
    const response = await late;
    expect(response.status).toBe(200);
    expect(await readJson(response)).toMatchObject({ exit_code: 0, stdout: "arrived during the save\n" });
    expect(fake.running).toBe(true);
    expect(fake.destroys).toEqual([]);
    expect(await computerStatus(name)).toMatchObject({ running: true, last_save: { reason: "idle" } });
    expect(await computerStorage(name, (storage) => storage.getAlarm())).not.toBeNull();
  });
});

describe("a stop that meets the idle stop", () => {
  it("a Stop now that lands during the idle save is finished, and the computer runs again after Resume", async () => {
    const { name, fake } = await ready();
    await execJson(name, "write diary.txt kept");
    await computerStorage(name, (storage) => storage.put("lastActivity", Date.now() - 11 * MINUTE));
    fake.backupGate.isHolding = true;
    const alarm = runAlarm(name);
    await until(() => fake.backupGate.waiting === 1, "the idle save");

    expect((await call("POST", `/internal/agents/${name}/stop`)).status).toBe(200);
    await releaseHeld(name, fake.backupGate);
    expect(await alarm).toBe(true);
    expect(fake.running).toBe(false);
    expect(fake.destroys).toEqual(["stop"]);
    expect(await computerStatus(name)).toMatchObject({ stopping: false });

    expect((await call("POST", `/internal/agents/${name}/resume`)).status).toBe(200);
    expect(await execJson(name, "cat diary.txt")).toMatchObject({ stdout: "kept" });
  });

  it("a stop that lands while the idle stop destroys the container leaves no stop behind", async () => {
    const { name, fake } = await ready();
    await execJson(name, "write a.txt saved");
    await call("POST", `/internal/agents/${name}/computer/save`);
    await computerStorage(name, (storage) => storage.put("lastActivity", Date.now() - 11 * MINUTE));
    fake.destroyGate.isHolding = true;
    const alarm = runAlarm(name);
    await until(() => fake.destroyGate.waiting === 1, "the idle destroy");

    expect(await readJson(await call("POST", `/internal/agents/${name}/computer/stop`))).toEqual({ name, computer: "stopping" });
    await releaseHeld(name, fake.destroyGate);
    expect(await alarm).toBe(true);
    expect(fake.destroys).toEqual(["idle"]);
    expect(await computerStatus(name)).toMatchObject({ running: false, stopping: false });
    expect(await execJson(name, "cat a.txt")).toMatchObject({ stdout: "saved" });
  });

  it("a stop left behind by a computer that is already down does not block the next command", async () => {
    const { name } = await ready();
    await computerStorage(name, (storage) => storage.put("stopRequested", true));
    expect(await execJson(name, "echo fine")).toMatchObject({ stdout: "fine\n" });
    expect(await computerStatus(name)).toMatchObject({ stopping: false });
  });

  it("the computer's own stop refuses new commands while it still runs", async () => {
    const { name, fake } = await ready();
    await execJson(name, "echo warm");
    const hanging = exec(name, "hang");
    await until(() => fake.runningCommands === 1, "the running command");
    // Ignore the SIGTERM, as a command that traps it would, so the computer stays up and stopping.
    fake.ignoreSignals = true;
    expect(await readJson(await call("POST", `/internal/agents/${name}/computer/stop`))).toEqual({ name, computer: "stopping" });
    const refused = await exec(name, "echo during");
    expect(refused.status).toBe(409);
    expect(await readJson(refused)).toEqual({ error: "stopping" });
    await finishHanging(name, fake);
    expect((await hanging).status).toBe(200);
  });
});

describe("a start that fails", () => {
  it("destroys the half-started container, charges the command nothing and says it never ran", async () => {
    const { name, fake } = await ready();
    fake.failReady = true;
    const response = await exec(name, "echo never");
    expect(response.status).toBe(503);
    expect(await readJson(response)).toEqual({ error: "start_failed" });
    expect(fake.destroys).toEqual(["start-failed"]);
    expect(fake.commandExecs).toHaveLength(0);
    expect(await computerSecondsUsed(name)).toBe(0);

    fake.failReady = false;
    expect(await execJson(name, "echo now")).toMatchObject({ stdout: "now\n" });
  });

  it("a failed restore never saves the empty workspace over the archive", async () => {
    const { name, fake } = await ready();
    await execJson(name, "write keep.txt precious");
    await call("POST", `/internal/agents/${name}/computer/stop`);
    await runAlarm(name);
    fake.failRestore = true;
    const response = await exec(name, "echo x");
    expect(response.status).toBe(503);
    expect(await readJson(response)).toEqual({ error: "start_failed" });
    expect(fake.running).toBe(false);
    expect(fake.archives.size).toBe(1);
    expect(await computerStorage(name, (storage) => storage.get("booting"))).toBe(false);

    fake.failRestore = false;
    expect(await execJson(name, "cat keep.txt")).toMatchObject({ stdout: "precious" });
  });

  it("a launch that fails after the start answers computer_unavailable and keeps the whole reservation", async () => {
    const { name, fake } = await ready();
    await execJson(name, "echo warm");
    fake.launchGate.isHolding = true;
    const lost = exec(name, "echo lost", 30);
    await until(() => fake.launchGate.waiting === 1, "the held launch");
    // The container goes away under the launch, so nothing can say whether the command started.
    fake.running = false;
    await releaseHeld(name, fake.launchGate);
    const response = await lost;
    expect(response.status).toBe(503);
    expect(await readJson(response)).toEqual({ error: "computer_unavailable" });
    expect(await computerSecondsUsed(name)).toBe(1 + 30);
    const sessions = await readJson(await call("GET", `/internal/agents/${name}/computer/sessions`));
    expect(sessions["commands"]).toMatchObject([{ status: "failed", charged_seconds: 30 }, { status: "done" }]);
  });
});

describe("Stop now and off reach the computer", () => {
  it("Stop now sends SIGTERM to a running command, then saves and destroys once it ends; resume does not start it", async () => {
    const { name, fake } = await ready();
    await execJson(name, "write work.txt half done");
    const hanging = exec(name, "hang");
    await until(() => fake.runningCommands === 1, "the running command");

    expect(await readJson(await call("POST", `/internal/agents/${name}/stop`))).toEqual({ name, stopped: true });
    expect(fake.signals).toEqual([15]);
    expect(await readJson(await hanging)).toMatchObject({ exit_code: 143 });
    expect(await runAlarm(name)).toBe(true);
    expect(fake.running).toBe(false);
    expect(fake.destroys).toEqual(["stop"]);
    expect((await computerStatus(name))["last_save"]).toMatchObject({ reason: "stop" });

    expect((await call("POST", `/internal/agents/${name}/resume`)).status).toBe(200);
    expect(fake.starts).toHaveLength(1);
    expect(await execJson(name, "cat work.txt")).toMatchObject({ stdout: "half done" });
    expect(fake.starts).toHaveLength(2);
  });

  it("Stop now that lands while a command waits for a save refuses it before it starts", async () => {
    const { name, fake } = await ready();
    await execJson(name, "write a.txt first");
    fake.backupGate.isHolding = true;
    const saving = call("POST", `/internal/agents/${name}/computer/save`);
    await until(() => fake.backupGate.waiting === 1, "the held save");
    const late = exec(name, "write b.txt late");
    await untilAnswered(async () => (await computerStatus(name))["running_commands"] === 1, "the command waiting for the save");

    expect((await call("POST", `/internal/agents/${name}/stop`)).status).toBe(200);
    await releaseHeld(name, fake.backupGate);
    expect((await saving).status).toBe(200);
    const response = await late;
    expect(response.status).toBe(409);
    expect(await readJson(response)).toEqual({ error: "stopping" });
    expect(fake.commandExecs.map((execCall) => execCall.cmd)).toEqual(["write a.txt first"]);

    await runAlarm(name);
    await until(() => fake.destroys.length === 1, "the stop's destroy");
    expect(fake.destroys).toEqual(["stop"]);
    expect([...fake.archives.values()].some((files) => files.has("b.txt"))).toBe(false);
  });

  it("Stop now that lands while a command is being launched still reaches it", async () => {
    const { name, fake } = await ready();
    await execJson(name, "echo warm");
    fake.launchGate.isHolding = true;
    const hanging = exec(name, "hang");
    await until(() => fake.launchGate.waiting === 1, "the held launch");

    expect((await call("POST", `/internal/agents/${name}/stop`)).status).toBe(200);
    expect(fake.signals).toEqual([]);
    await releaseHeld(name, fake.launchGate);
    try {
      await until(() => fake.signals.length > 0, "SIGTERM for the command launched during Stop now");
    } finally {
      // Without the signal the command would hang for good; end it so the test cannot.
      await finishHanging(name, fake);
    }
    expect(fake.signals).toEqual([15]);
    expect(await readJson(await hanging)).toMatchObject({ exit_code: 143 });
  });

  it("off destroys the computer without a save, keeps the archive and never starts it again", async () => {
    const { name, fake } = await ready();
    await execJson(name, "write a.txt saved");
    await call("POST", `/internal/agents/${name}/computer/save`);
    await execJson(name, "write b.txt never saved");

    expect((await call("POST", `/internal/agents/${name}/level`, { body: { level: "off" } })).status).toBe(200);
    expect(fake.running).toBe(false);
    expect(fake.destroys).toEqual(["off"]);
    expect([...fake.archives.keys()]).toEqual(["archive-1"]);
    expect(fake.deletedArchives).toEqual([]);

    expect((await exec(name, "echo back")).status).toBe(410);
    // Even asked directly, the computer refuses: nothing starts it while it is off, so the archive is never restored.
    expect(await computerStub(name).exec({ agent: name, cmd: "echo direct", timeoutSec: 5 })).toEqual({ ok: false, error: "off" });
    expect(await runAlarm(name)).toBe(false);
    expect(fake.starts).toHaveLength(1);
    expect(fake.log.filter((step) => step === "restore")).toHaveLength(0);
    expect(await computerStatus(name)).toMatchObject({ off: true, running: false, backup: { id: "archive-1" } });
  });

  it("off while a command runs kills it with the container and saves nothing", async () => {
    const { name, fake } = await ready();
    await execJson(name, "write a.txt unsaved");
    const hanging = exec(name, "hang");
    await until(() => fake.runningCommands === 1, "the running command");
    expect((await call("POST", `/internal/agents/${name}/level`, { body: { level: "off" } })).status).toBe(200);
    expect(await readJson(await hanging)).toMatchObject({ exit_code: 137 });
    expect(fake.archives.size).toBe(0);
    expect(fake.destroys).toEqual(["off"]);
  });
});

describe("computer seconds", () => {
  it("charge the command's duration, at least one second, and shorten the time limit to what is left today", async () => {
    const { name, fake } = await ready();
    await execJson(name, "echo one");
    expect(await computerSecondsUsed(name)).toBe(1);

    expect(await (await bodyStub(name)).addUsage("computer_seconds", DAILY_CAPS.computer_seconds - 11)).toMatchObject({ ok: true });
    const result = await execJson(name, "echo limited", 120);
    expect(result).toMatchObject({ timeout_sec: 10, charged_seconds: 1 });
    expect(fake.commandExecs.at(-1)?.timeoutSec).toBe(10);
    expect(await computerSecondsUsed(name)).toBe(DAILY_CAPS.computer_seconds - 9);
  });
});

describe("awake time counts against computer seconds", () => {
  it("charges the minutes the computer stays up after a command that left a process running", async () => {
    const { name, fake } = await ready();
    expect(await execJson(name, "detach")).toMatchObject({ exit_code: 0, charged_seconds: 1 });
    expect(fake.detached).toBe(1);
    expect(await runAlarm(name)).toBe(true);
    expect(await computerSecondsUsed(name)).toBe(1);

    // Nine minutes on: the command paid for one second, but the computer has been up all along.
    await computerStorage(name, (storage) => storage.put("idleSince", Date.now() - 9 * MINUTE));
    expect(await runAlarm(name)).toBe(true);
    expect(await computerSecondsUsed(name)).toBeGreaterThanOrEqual(1 + 9 * 60);
    expect(await computerSecondsUsed(name)).toBeLessThan(1 + 9 * 60 + 5);
    expect(fake.running).toBe(true);
  });

  it("once today's seconds are used up, saves and stops the computer, which ends what was left running", async () => {
    const { name, fake } = await ready();
    await execJson(name, "write work.txt kept");
    await execJson(name, "detach");
    const left = 60;
    const used = await computerSecondsUsed(name);
    expect(await (await bodyStub(name)).addUsage("computer_seconds", DAILY_CAPS.computer_seconds - used - left)).toMatchObject({ ok: true });

    await computerStorage(name, (storage) => storage.put("idleSince", Date.now() - 2 * MINUTE));
    expect(await runAlarm(name)).toBe(true);
    expect(fake.running).toBe(false);
    expect(fake.destroys).toEqual(["stop"]);
    expect(fake.detached).toBe(0);
    expect(await computerStatus(name)).toMatchObject({ stopping: false, last_save: { reason: "stop" } });

    const refused = await exec(name, "echo more");
    expect(refused.status).toBe(429);
    expect(await readJson(refused)).toMatchObject({ error: "cap", kind: "computer_seconds", remaining: 0 });
    expect(fake.starts).toHaveLength(1);
  });

  it("a command that reserved the day's last seconds runs to its end; the check after it stops the computer", async () => {
    const { name, fake } = await ready();
    await execJson(name, "write work.txt kept");
    const body = await bodyStub(name);
    const left = 10;
    expect(await body.addUsage("computer_seconds", DAILY_CAPS.computer_seconds - (await computerSecondsUsed(name)) - left)).toMatchObject({ ok: true });
    const hanging = exec(name, "hang", 120);
    await until(() => fake.runningCommands === 1, "the running command");
    // Its reservation holds the last seconds, so none are left, but it was given them before it started.
    expect(await body.chargeComputerAwakeTime(0)).toEqual({ remaining: 0, commandsInFlight: 1 });
    expect(await runAlarm(name)).toBe(true);
    expect(fake.running).toBe(true);
    expect(fake.signals).toEqual([]);
    await finishHanging(name, fake);
    expect(await readJson(await hanging)).toMatchObject({ exit_code: 0, timeout_sec: left, charged_seconds: 1 });
    expect(await body.chargeComputerAwakeTime(0)).toEqual({ remaining: left - 1, commandsInFlight: 0 });

    await computerStorage(name, (storage) => storage.put("idleSince", Date.now() - 2 * MINUTE));
    expect(await runAlarm(name)).toBe(true);
    expect(fake.destroys).toEqual(["stop"]);
    expect(await computerStatus(name)).toMatchObject({ running: false, stopping: false, last_save: { reason: "stop" } });
  });

  it("charges a computer that went down unseen for at most the inactivity timeout", async () => {
    const { name, fake } = await ready();
    await execJson(name, "echo one");
    // The container died on its own a day ago, and no destroy closed its last awake span.
    await computerStorage(name, (storage) => storage.put("idleSince", Date.now() - 24 * 60 * MINUTE));
    fake.running = false;
    await runAlarm(name);
    expect(await computerSecondsUsed(name)).toBe(1 + 5 * 60);
  });
});
