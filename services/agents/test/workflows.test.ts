import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { AgentBody } from "../src/body";
import type { ApiBinding } from "../src/level-source";
import type { IncomingMail } from "../src/mail";
import type { Delivery } from "../src/schedules";
import {
  HttpWorkflowEvents,
  MAX_OUTSIDE_RUNS_PER_DAY,
  MAX_WEBHOOK_BYTES,
  MAX_WORKFLOWS,
  RUNS_KEPT,
  VERSIONS_KEPT,
  nextScheduleRun,
  type WorkflowEvent,
} from "../src/workflows";
import { TEST_API_KEY } from "./fixtures";
import { bodyStub, call, makeAgent, readJson, setLevelSource, uniqueName } from "./helpers";

/*
 * The owner's workflows (spec "Workflows and live view", sections 1 and 2): the routes with the real body behind them,
 * and a stand-in for the API's event route, so every event a run sends is seen here.
 */

type Json = Record<string, unknown>;

interface FakeApi {
  readonly events: WorkflowEvent[];
  answer: Delivery;
}

async function fakeEvents(name: string, answer: Delivery = { ok: true, duplicate: false }): Promise<FakeApi> {
  const fake: FakeApi = { events: [], answer };
  await runInDurableObject(await bodyStub(name), (body: AgentBody) => {
    body.workflowEvents = {
      send: async (event) => {
        fake.events.push(event);
        return fake.answer;
      },
    };
    body.mailEvents = {
      send: async () => ({ ok: true, duplicate: false }),
      reportHeld: async () => ({ ok: true, duplicate: false }),
    };
  });
  return fake;
}

/** An agent with the event route faked, ready for workflows. */
async function agent(level: "verified" | "facts" = "verified"): Promise<{ name: string; userId: string; api: FakeApi }> {
  const made = await makeAgent(level);
  return { ...made, api: await fakeEvents(made.name) };
}

const base = (name: string): string => `/internal/agents/${name}/workflows`;

function asObject(value: unknown): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("expected an object");
  return Object.fromEntries(Object.entries(value));
}

function asList(value: unknown): Json[] {
  if (!Array.isArray(value)) throw new Error("expected a list");
  return value.map(asObject);
}

function text(value: unknown): string {
  if (typeof value !== "string") throw new Error("expected text");
  return value;
}

const MANUAL = { kind: "manual" } as const;
const WEEKDAYS = { kind: "schedule", time: "09:00", days: [1, 2, 3, 4, 5], zone: "Asia/Kolkata" } as const;
const STEPS = ["Read today's calendar", "Write /workspace/plans/today.md with the plan"];

async function create(name: string, body: unknown = { name: "Daily plan note", steps: STEPS, trigger: MANUAL }): Promise<Json> {
  const response = await call("POST", base(name), { body });
  expect(response.status).toBe(201);
  return readJson(response);
}

async function get(name: string, id: string): Promise<Json> {
  const response = await call("GET", `${base(name)}/${id}`);
  expect(response.status).toBe(200);
  return readJson(response);
}

function report(name: string, id: string, runId: string, body: unknown): Promise<Response> {
  return call("POST", `${base(name)}/${id}/runs/${runId}`, { body });
}

function lastTestRun(workflow: Json): string {
  return text(asObject(workflow["last_test"])["run_id"]);
}

/** Saves a workflow and passes its test, so it is live. */
async function live(name: string, trigger: unknown = MANUAL): Promise<Json> {
  const made = await create(name, { name: "Live one", steps: STEPS, trigger });
  const id = text(made["id"]);
  const passed = await report(name, id, lastTestRun(made), { outcome: "passed", summary: "All steps ran." });
  expect(passed.status).toBe(200);
  const workflow = await readJson(passed);
  expect(workflow["status"]).toBe("live");
  return workflow;
}

async function workflowJobs(name: string): Promise<{ callback: string; payload: unknown; time: number }[]> {
  return runInDurableObject(await bodyStub(name), async (body: AgentBody) =>
    (await body.listSchedules())
      .filter((job) => job.callback === "onOwnerWorkflowDue" || job.callback === "onOwnerWorkflowRetry")
      .map((job) => ({ callback: job.callback, payload: job.payload, time: job.time })),
  );
}

describe("saving a workflow", () => {
  it("saves it, starts its test at once, and sends the brain the event of the spec", async () => {
    const { name, userId, api } = await agent();
    const workflow = await create(name);
    expect(workflow).toMatchObject({
      name: "Daily plan note",
      steps: STEPS,
      trigger: { kind: "manual" },
      status: "testing",
      version: 1,
      versions: [],
      webhook_url: null,
      next_run_at: null,
    });
    expect(text(workflow["id"])).toMatch(/^wf_[0-9a-f]{16}$/);
    const lastTest = asObject(workflow["last_test"]);
    expect(lastTest).toMatchObject({ outcome: "running", held: [], summary: "", conversation_id: null });
    expect(asList(workflow["runs"])).toEqual([
      { run_id: lastTest["run_id"], at: expect.any(Number), trigger: "test", conversation_id: null, outcome: "running", summary: "" },
    ]);

    expect(api.events).toEqual([
      {
        kind: "workflow",
        agent: name,
        user_id: userId,
        workflow_id: workflow["id"],
        version: 1,
        run_id: lastTest["run_id"],
        trigger: "test",
        test: true,
        name: "Daily plan note",
        steps: STEPS,
        input: null,
        fired_at: expect.any(Number),
      },
    ]);
  });

  it("keeps a schedule trigger's days sorted and unique, its zone canonical, and mail senders lower-cased", async () => {
    const { name } = await agent();
    const scheduled = await create(name, { name: "n", steps: ["s"], trigger: { kind: "schedule", time: "07:05", days: [5, 1, 5, 3], zone: "america/new_york", extra: 1 } });
    expect(scheduled["trigger"]).toEqual({ kind: "schedule", time: "07:05", days: [1, 3, 5], zone: "America/New_York" });
    const kolkata = await create(name, { name: "n", steps: ["s"], trigger: { ...WEEKDAYS, zone: "Asia/Kolkata" } });
    expect(asObject(kolkata["trigger"])["zone"]).toBe("Asia/Kolkata");
    const mail = await create(name, { name: "n", steps: ["s"], trigger: { kind: "mail", from: ["Boss@Example.com", "boss@example.com"] } });
    expect(mail["trigger"]).toEqual({ kind: "mail", from: ["boss@example.com"] });
  });

  it.each([
    ["no name", { steps: ["s"], trigger: MANUAL }, "name_invalid"],
    ["a blank name", { name: "  ", steps: ["s"], trigger: MANUAL }, "name_invalid"],
    ["a name of 81 characters", { name: "n".repeat(81), steps: ["s"], trigger: MANUAL }, "name_invalid"],
    ["no steps", { name: "n", steps: [], trigger: MANUAL }, "steps_invalid"],
    ["21 steps", { name: "n", steps: Array.from({ length: 21 }, () => "s"), trigger: MANUAL }, "steps_invalid"],
    ["a step of 501 characters", { name: "n", steps: ["s".repeat(501)], trigger: MANUAL }, "steps_invalid"],
    ["a blank step", { name: "n", steps: ["s", " "], trigger: MANUAL }, "steps_invalid"],
    ["steps as text", { name: "n", steps: "s", trigger: MANUAL }, "steps_invalid"],
    ["no trigger", { name: "n", steps: ["s"] }, "trigger_invalid"],
    ["an unknown trigger", { name: "n", steps: ["s"], trigger: { kind: "hourly" } }, "trigger_invalid"],
    ["a time past 23:59", { name: "n", steps: ["s"], trigger: { ...WEEKDAYS, time: "24:00" } }, "trigger_invalid"],
    ["no days", { name: "n", steps: ["s"], trigger: { ...WEEKDAYS, days: [] } }, "trigger_invalid"],
    ["a day 8", { name: "n", steps: ["s"], trigger: { ...WEEKDAYS, days: [1, 8] } }, "trigger_invalid"],
    ["a day 0", { name: "n", steps: ["s"], trigger: { ...WEEKDAYS, days: [0] } }, "trigger_invalid"],
    ["a zone Intl does not know", { name: "n", steps: ["s"], trigger: { ...WEEKDAYS, zone: "Mars/Olympus" } }, "zone_invalid"],
    ["no zone", { name: "n", steps: ["s"], trigger: { kind: "schedule", time: "09:00", days: [1] } }, "zone_invalid"],
    ["eleven senders", { name: "n", steps: ["s"], trigger: { kind: "mail", from: Array.from({ length: 11 }, (_u, i) => `a${i}@b.c`) } }, "trigger_invalid"],
    ["a sender that is no address", { name: "n", steps: ["s"], trigger: { kind: "mail", from: ["not an address"] } }, "trigger_invalid"],
  ])("refuses %s", async (_label, body, error) => {
    const { name, api } = await agent();
    const response = await call("POST", base(name), { body });
    expect(response.status).toBe(400);
    expect(await readJson(response)).toEqual({ error });
    expect(api.events).toEqual([]);
  });

  it(`holds at most ${MAX_WORKFLOWS} workflows`, async () => {
    const { name } = await agent();
    for (let i = 0; i < MAX_WORKFLOWS; i += 1) await create(name, { name: `w${i}`, steps: ["s"], trigger: MANUAL });
    const over = await call("POST", base(name), { body: { name: "one more", steps: ["s"], trigger: MANUAL } });
    expect(over.status).toBe(409);
    expect(await readJson(over)).toEqual({ error: "workflow_limit" });
    const listed = await readJson(await call("GET", base(name)));
    expect(asList(listed["workflows"])).toHaveLength(MAX_WORKFLOWS);
    expect(listed["limit"]).toBe(MAX_WORKFLOWS);
  });

  it("refuses while stopped (423), once off (410), and below a verified owner after asking the API (403)", async () => {
    const { name } = await agent();
    await call("POST", `/internal/agents/${name}/stop`);
    expect((await call("POST", base(name), { body: { name: "n", steps: ["s"], trigger: MANUAL } })).status).toBe(423);
    await call("POST", `/internal/agents/${name}/resume`);

    await setLevelSource(name, { ok: true, level: "visitor" });
    const low = await call("POST", base(name), { body: { name: "n", steps: ["s"], trigger: MANUAL } });
    expect(low.status).toBe(403);
    expect(await readJson(low)).toEqual({ error: "level" });

    expect((await call("POST", `/internal/agents/${name}/level`, { body: { level: "off" } })).status).toBe(200);
    expect((await call("POST", base(name), { body: { name: "n", steps: ["s"], trigger: MANUAL } })).status).toBe(410);
  });

  it("answers only the API's key, an empty 404 for an unknown agent, and 400/409 for bad or unknown ids", async () => {
    const { name } = await agent();
    expect((await call("GET", base(name), { key: null })).status).toBe(401);
    expect((await call("POST", base(name), { key: null, body: { name: "n", steps: ["s"], trigger: MANUAL } })).status).toBe(401);
    const unknown = await call("GET", base(uniqueName()));
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).toBe("");
    expect(await readJson(await call("GET", `${base(name)}/wf_nothex`))).toEqual({ error: "workflow_id_invalid" });
    const missing = await call("GET", `${base(name)}/wf_0123456789abcdef`);
    expect(missing.status).toBe(409);
    expect(await readJson(missing)).toEqual({ error: "workflow_not_found" });
  });
});

describe("the status flow", () => {
  it("goes live when the test passes, with what was held back, and failed_test when it fails", async () => {
    const { name } = await agent();
    const made = await create(name);
    const id = text(made["id"]);
    const held = [{ tool: "send_agent_mail", summary: "To a@b.c: Daily plan" }];
    const passed = await report(name, id, lastTestRun(made), { outcome: "passed", summary: "Plan written.", held, conversation_id: "conv-1" });
    expect(passed.status).toBe(200);
    const workflow = await readJson(passed);
    expect(workflow["status"]).toBe("live");
    expect(workflow["last_test"]).toMatchObject({ outcome: "passed", summary: "Plan written.", held, conversation_id: "conv-1" });
    expect(asList(workflow["runs"])[0]).toMatchObject({ trigger: "test", outcome: "done", conversation_id: "conv-1" });

    const other = await create(name);
    const failed = await readJson(await report(name, text(other["id"]), lastTestRun(other), { outcome: "failed", summary: "Step 2 could not be done." }));
    expect(failed["status"]).toBe("failed_test");
    expect(failed["last_test"]).toMatchObject({ outcome: "failed" });
  });

  it("refuses a report that is malformed or names no run of the workflow", async () => {
    const { name } = await agent();
    const made = await create(name);
    const id = text(made["id"]);
    for (const [body, error] of [
      [{ outcome: "great" }, "outcome_invalid"],
      [{ outcome: "done", summary: 5 }, "summary_invalid"],
      [{ outcome: "done", held: [{ tool: "x" }] }, "held_invalid"],
      [{ outcome: "done", conversation_id: "" }, "conversation_id_invalid"],
    ] as const) {
      const response = await report(name, id, lastTestRun(made), body);
      expect(response.status).toBe(400);
      expect(await readJson(response)).toEqual({ error });
    }
    const unknown = await report(name, id, "run_0123456789abcdef", { outcome: "done" });
    expect(unknown.status).toBe(409);
    expect(await readJson(unknown)).toEqual({ error: "run_not_found" });
    expect((await report(name, id, "run_bad", { outcome: "done" })).status).toBe(400);
  });

  it("makes a new version on a change, keeps the last ten, and an older test's report no longer decides", async () => {
    const { name, api } = await agent();
    const made = await create(name);
    const id = text(made["id"]);
    const firstTest = lastTestRun(made);
    const updated = await call("PUT", `${base(name)}/${id}`, { body: { name: "Renamed", steps: ["Only step"] } });
    expect(updated.status).toBe(200);
    const workflow = await readJson(updated);
    expect(workflow).toMatchObject({ name: "Renamed", steps: ["Only step"], version: 2, status: "testing" });
    expect(asList(workflow["versions"])).toEqual([
      { version: 1, name: "Daily plan note", steps: STEPS, trigger: { kind: "manual" }, saved_at: expect.any(Number) },
    ]);
    expect(api.events.map((event) => [event.trigger, event.version, event.name])).toEqual([
      ["test", 1, "Daily plan note"],
      ["test", 2, "Renamed"],
    ]);
    // The first test's report comes in late: it is recorded, and the status waits for the current test.
    const late = await readJson(await report(name, id, firstTest, { outcome: "passed" }));
    expect(late["status"]).toBe("testing");

    for (let i = 0; i < 11; i += 1) {
      expect((await call("PUT", `${base(name)}/${id}`, { body: { name: `Name ${i}` } })).status).toBe(200);
    }
    const after = await get(name, id);
    expect(after["version"]).toBe(13);
    const versions = asList(after["versions"]);
    expect(versions).toHaveLength(VERSIONS_KEPT);
    expect(versions[0]?.["version"]).toBe(12);
    expect(versions[VERSIONS_KEPT - 1]?.["version"]).toBe(3);
    expect(asList(after["runs"])).toHaveLength(RUNS_KEPT - 7);
  });

  it("changes nothing for an update that changes nothing, and refuses an empty one", async () => {
    const { name, api } = await agent();
    const made = await create(name);
    const id = text(made["id"]);
    const same = await readJson(await call("PUT", `${base(name)}/${id}`, { body: { name: "Daily plan note", trigger: MANUAL } }));
    expect(same["version"]).toBe(1);
    expect(api.events).toHaveLength(1);
    const empty = await call("PUT", `${base(name)}/${id}`, { body: {} });
    expect(empty.status).toBe(400);
    expect(await readJson(empty)).toEqual({ error: "nothing_to_change" });
  });

  it("keeps the last twenty runs", async () => {
    const { name } = await agent();
    const id = text((await live(name))["id"]);
    for (let i = 0; i < RUNS_KEPT + 3; i += 1) expect((await call("POST", `${base(name)}/${id}/run`)).status).toBe(200);
    const runs = asList((await get(name, id))["runs"]);
    expect(runs).toHaveLength(RUNS_KEPT);
    expect(runs.every((run) => run["trigger"] === "manual")).toBe(true);
  });

  it("starts a test again from any status but testing", async () => {
    const { name, api } = await agent();
    const made = await create(name);
    const id = text(made["id"]);
    const busy = await call("POST", `${base(name)}/${id}/test`);
    expect(busy.status).toBe(409);
    expect(await readJson(busy)).toEqual({ error: "testing" });
    await report(name, id, lastTestRun(made), { outcome: "failed" });
    const again = await call("POST", `${base(name)}/${id}/test`);
    expect(again.status).toBe(200);
    expect((await readJson(again))["status"]).toBe("testing");
    expect(api.events.filter((event) => event.test)).toHaveLength(2);
  });

  it("runs by hand only when live, sending a manual run", async () => {
    const { name, api } = await agent();
    const draft = await create(name);
    const refused = await call("POST", `${base(name)}/${text(draft["id"])}/run`);
    expect(refused.status).toBe(409);
    expect(await readJson(refused)).toEqual({ error: "not_live" });

    const id = text((await live(name))["id"]);
    const ran = await call("POST", `${base(name)}/${id}/run`);
    expect(ran.status).toBe(200);
    const runId = text((await readJson(ran))["run_id"]);
    expect(api.events.at(-1)).toMatchObject({ trigger: "manual", test: false, run_id: runId, input: null });
    const done = await readJson(await report(name, id, runId, { outcome: "done", summary: "Done." }));
    expect(done["status"]).toBe("live");
    expect(asList(done["runs"])[0]).toMatchObject({ run_id: runId, outcome: "done", summary: "Done." });
  });

  it("pauses only a live workflow, resumes only a paused one, and arms or disarms its schedule", async () => {
    const { name } = await agent();
    const workflow = await live(name, WEEKDAYS);
    const id = text(workflow["id"]);
    expect(workflow["next_run_at"]).toEqual(expect.any(Number));
    expect(await workflowJobs(name)).toEqual([
      { callback: "onOwnerWorkflowDue", payload: { workflowId: id, at: workflow["next_run_at"] }, time: Number(workflow["next_run_at"]) / 1000 },
    ]);

    const paused = await readJson(await call("POST", `${base(name)}/${id}/pause`));
    expect(paused).toMatchObject({ status: "paused", next_run_at: null });
    expect(await workflowJobs(name)).toEqual([]);
    expect((await call("POST", `${base(name)}/${id}/pause`)).status).toBe(409);

    const resumed = await readJson(await call("POST", `${base(name)}/${id}/resume`));
    expect(resumed).toMatchObject({ status: "live", next_run_at: workflow["next_run_at"] });
    expect(await workflowJobs(name)).toHaveLength(1);
    const again = await call("POST", `${base(name)}/${id}/resume`);
    expect(again.status).toBe(409);
    expect(await readJson(again)).toEqual({ error: "not_paused" });
  });

  it("deletes a workflow and its jobs, and a delete sent twice is not an error", async () => {
    const { name } = await agent();
    const id = text((await live(name, WEEKDAYS))["id"]);
    expect(await readJson(await call("DELETE", `${base(name)}/${id}`))).toEqual({ id, removed: true });
    expect(await readJson(await call("DELETE", `${base(name)}/${id}`))).toEqual({ id, removed: false });
    expect(await workflowJobs(name)).toEqual([]);
  });
});

describe("firing a schedule trigger", () => {
  it("fires only a live workflow due at that moment, and arms the next time", async () => {
    const { name, api } = await agent();
    const workflow = await live(name, { kind: "schedule", time: "09:00", days: [1, 2, 3, 4, 5, 6, 7], zone: "UTC" });
    const id = text(workflow["id"]);
    const dueAt = Number(workflow["next_run_at"]);
    const stub = await bodyStub(name);

    expect(await runInDurableObject(stub, (body: AgentBody) => body.runOwnerWorkflowSchedule(id, dueAt - 60_000))).toBe("stale");
    expect(await runInDurableObject(stub, (body: AgentBody) => body.runOwnerWorkflowSchedule(id, dueAt, dueAt + 1_000))).toBe("fired");
    expect(api.events.at(-1)).toMatchObject({ trigger: "schedule", test: false, fired_at: dueAt, input: null });
    const after = await get(name, id);
    expect(after["next_run_at"]).toBe(dueAt + 86_400_000);
    expect(asList(after["runs"])[0]).toMatchObject({ trigger: "schedule", outcome: "running", at: dueAt });
    expect(await workflowJobs(name)).toHaveLength(1);
  });

  it("does not fire a paused workflow, and records a skipped run while stopped, with no brain call", async () => {
    const { name, api } = await agent();
    const workflow = await live(name, WEEKDAYS);
    const id = text(workflow["id"]);
    const dueAt = Number(workflow["next_run_at"]);
    const stub = await bodyStub(name);
    const sent = api.events.length;

    await call("POST", `/internal/agents/${name}/stop`);
    expect(await runInDurableObject(stub, (body: AgentBody) => body.runOwnerWorkflowSchedule(id, dueAt, dueAt))).toBe("skipped");
    expect(api.events).toHaveLength(sent);
    const skipped = await get(name, id);
    expect(asList(skipped["runs"])[0]).toMatchObject({ trigger: "schedule", outcome: "skipped" });
    expect(skipped["next_run_at"]).toBeGreaterThan(dueAt);
    await call("POST", `/internal/agents/${name}/resume`);

    await call("POST", `${base(name)}/${id}/pause`);
    expect(await runInDurableObject(stub, (body: AgentBody) => body.runOwnerWorkflowSchedule(id, Number(skipped["next_run_at"])))).toBe("stale");
    expect(api.events).toHaveLength(sent);
  });

  it("fires from the body's alarm beside an owner's schedule, which keeps its own job", async () => {
    const { name, api } = await agent();
    const workflow = await live(name, WEEKDAYS);
    const id = text(workflow["id"]);
    const scheduled = await call("POST", `/internal/agents/${name}/schedules`, { body: { task: "t", when: { kind: "daily", time: "07:30" } } });
    expect(scheduled.status).toBe(201);
    const stub = await bodyStub(name);
    // Moves the workflow's next run into the past, with its job, so the alarm finds it due now.
    const dueAt = Math.floor((Date.now() - 5_000) / 1000) * 1000;
    await runInDurableObject(stub, async (body: AgentBody, state) => {
      for (const job of await body.listSchedules()) if (job.callback === "onOwnerWorkflowDue") await body.cancelSchedule(job.id);
      const row = state.storage.sql.exec("SELECT doc FROM workflows WHERE id = ?", id).toArray()[0];
      const doc = asObject(JSON.parse(text(row?.["doc"])));
      state.storage.sql.exec("UPDATE workflows SET doc = ? WHERE id = ?", JSON.stringify({ ...doc, nextRunAt: dueAt }), id);
      await body.schedule(new Date(dueAt), "onOwnerWorkflowDue", { workflowId: id, at: dueAt }, { retry: { maxAttempts: 1 } });
    });
    await runDurableObjectAlarm(stub);
    expect(api.events.at(-1)).toMatchObject({ trigger: "schedule", workflow_id: id, fired_at: dueAt });
    const jobs = await runInDurableObject(stub, async (body: AgentBody) => (await body.listSchedules()).map((job) => job.callback).sort());
    expect(jobs).toEqual(["onOwnerScheduleDue", "onOwnerWorkflowDue"]);
  });

  it("retries an event the API could not take, once, a minute on", async () => {
    const { name, api } = await agent();
    api.answer = { ok: false, refused: false, retryable: true, reason: "status_503" };
    const made = await create(name);
    const id = text(made["id"]);
    const runId = lastTestRun(made);
    const retries = (await workflowJobs(name)).filter((job) => job.callback === "onOwnerWorkflowRetry");
    expect(retries).toEqual([
      { callback: "onOwnerWorkflowRetry", payload: { workflowId: id, runId, input: null, firedAt: expect.any(Number) }, time: expect.any(Number) },
    ]);
    expect((retries[0]?.time ?? 0) * 1000).toBeGreaterThan(Date.now() + 50_000);
    expect((await get(name, id))["status"]).toBe("testing");

    const stub = await bodyStub(name);
    await runInDurableObject(stub, (body: AgentBody) => body.retryOwnerWorkflowRun(id, runId, null, Date.now()));
    expect(api.events.map((event) => event.run_id)).toEqual([runId, runId]);
    const failed = await get(name, id);
    expect(failed["status"]).toBe("failed_test");
    expect(failed["last_test"]).toMatchObject({ outcome: "failed", summary: expect.stringContaining("could not be reached") });
  });

  it("fails a test at once when the API refuses for good", async () => {
    const { name, api } = await agent();
    api.answer = { ok: false, refused: false, retryable: false, reason: "status_400" };
    const made = await create(name);
    expect(made["status"]).toBe("failed_test");
    expect(await workflowJobs(name)).toEqual([]);
  });
});

describe("next_run_at", () => {
  const at = (iso: string): number => Date.parse(iso);
  const schedule = (time: string, days: number[], zone: string) => ({ kind: "schedule" as const, time, days, zone });

  it("reads the time in the trigger's zone", () => {
    // 09:00 in Kolkata is 03:30 UTC; Wed 13 Jan 2027 at 02:00 UTC is before it.
    expect(nextScheduleRun(schedule("09:00", [1, 2, 3, 4, 5, 6, 7], "Asia/Kolkata"), at("2027-01-13T02:00:00Z"))).toBe(at("2027-01-13T03:30:00Z"));
    expect(nextScheduleRun(schedule("09:00", [1, 2, 3, 4, 5, 6, 7], "Asia/Kolkata"), at("2027-01-13T03:30:00Z"))).toBe(at("2027-01-14T03:30:00Z"));
  });

  it("skips days not listed, and reads the weekday in the zone, not in UTC", () => {
    // Fri 12 Mar 2027 15:00 UTC; weekdays at 09:00 New York come next on Monday.
    expect(nextScheduleRun(schedule("09:00", [1, 2, 3, 4, 5], "America/New_York"), at("2027-03-12T15:00:00Z"))).toBe(at("2027-03-15T13:00:00Z"));
    // Sun 10 Jan 2027 20:00 UTC is already Monday 01:30 in Kolkata: Monday's 09:00 there comes first.
    expect(nextScheduleRun(schedule("09:00", [1], "Asia/Kolkata"), at("2027-01-10T20:00:00Z"))).toBe(at("2027-01-11T03:30:00Z"));
  });

  it("keeps the wall-clock time across a change of daylight saving time", () => {
    const daily = schedule("09:00", [1, 2, 3, 4, 5, 6, 7], "America/New_York");
    // Sat 13 Mar 2027 09:00 EST is 14:00 UTC; Sun 14 Mar, after the clocks go forward, 09:00 EDT is 13:00 UTC.
    expect(nextScheduleRun(daily, at("2027-03-13T12:00:00Z"))).toBe(at("2027-03-13T14:00:00Z"));
    expect(nextScheduleRun(daily, at("2027-03-13T14:00:00Z"))).toBe(at("2027-03-14T13:00:00Z"));
    // Back in November: Sat 6 Nov 09:00 EDT is 13:00 UTC, Sun 7 Nov 09:00 EST is 14:00 UTC.
    expect(nextScheduleRun(daily, at("2027-11-06T13:00:00Z"))).toBe(at("2027-11-07T14:00:00Z"));
    const london = schedule("08:15", [7], "Europe/London");
    // Sun 28 Mar 2027 is the first day of British Summer Time: 08:15 BST is 07:15 UTC.
    expect(nextScheduleRun(london, at("2027-03-27T12:00:00Z"))).toBe(at("2027-03-28T07:15:00Z"));
  });

  it("runs a time the clocks skip at the first moment after the gap, and a time that happens twice once", () => {
    // 02:30 does not exist in New York on 14 Mar 2027: the clock reads 03:30 EDT then, 07:30 UTC.
    const skipped = schedule("02:30", [7], "America/New_York");
    expect(nextScheduleRun(skipped, at("2027-03-13T12:00:00Z"))).toBe(at("2027-03-14T07:30:00Z"));
    // 01:30 happens twice on 7 Nov 2027: the first, 01:30 EDT, is 05:30 UTC; the next is a week on.
    const twice = schedule("01:30", [7], "America/New_York");
    expect(nextScheduleRun(twice, at("2027-11-06T12:00:00Z"))).toBe(at("2027-11-07T05:30:00Z"));
    expect(nextScheduleRun(twice, at("2027-11-07T05:30:00Z"))).toBe(at("2027-11-14T06:30:00Z"));
  });
});

describe("the webhook door", () => {
  async function hookWorkflow(name: string): Promise<{ id: string; url: string; path: string }> {
    const workflow = await live(name, { kind: "webhook" });
    const url = text(workflow["webhook_url"]);
    expect(url).toMatch(new RegExp(`^https://playdeck-agents\\.test/w/${name}/[A-Za-z0-9_-]{43}$`));
    return { id: text(workflow["id"]), url, path: new URL(url).pathname };
  }

  function knock(path: string, body: unknown = { hello: "world" }): Promise<Response> {
    return call("POST", path, { key: null, body });
  }

  async function expectEmpty404(response: Response): Promise<void> {
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
    expect(response.headers.get("Content-Type")).toBeNull();
  }

  it("starts a run of a live webhook workflow with the body as its input", async () => {
    const { name, api } = await agent();
    const { id, path } = await hookWorkflow(name);
    const response = await call("POST", path, { key: null, body: '{"order":42}' });
    expect(response.status).toBe(202);
    const runId = text((await readJson(response))["run_id"]);
    expect(api.events.at(-1)).toMatchObject({ trigger: "webhook", test: false, workflow_id: id, run_id: runId, input: { body: '{"order":42}' } });
    expect(asList((await get(name, id))["runs"])[0]).toMatchObject({ run_id: runId, trigger: "webhook", outcome: "running" });
  });

  it("answers the same empty 404 for an unknown agent, a wrong or malformed hook, and a workflow that is not live", async () => {
    const { name, api } = await agent();
    const { id, path } = await hookWorkflow(name);
    const sent = api.events.length;
    const hook = path.split("/").at(-1) ?? "";
    const wrong = `${hook.slice(0, -1)}${hook.endsWith("A") ? "B" : "A"}`;
    await expectEmpty404(await knock(`/w/${name}/${wrong}`));
    await expectEmpty404(await knock(`/w/${uniqueName()}/${hook}`));
    await expectEmpty404(await knock(`/w/${name}/short`));
    await expectEmpty404(await call("GET", path, { key: null }));

    await call("POST", `${base(name)}/${id}/pause`);
    await expectEmpty404(await knock(path));
    await call("POST", `${base(name)}/${id}/resume`);

    await setLevelSource(name, { ok: true, level: "visitor" });
    await expectEmpty404(await knock(path));
    expect(api.events).toHaveLength(sent);

    // A test makes it not live: its link answers like any other miss.
    await setLevelSource(name, { ok: true, level: "verified" });
    await call("POST", `${base(name)}/${id}/test`);
    await expectEmpty404(await knock(path));
  });

  it(`refuses a body over ${MAX_WEBHOOK_BYTES} bytes at every address alike`, async () => {
    const { name } = await agent();
    const { path } = await hookWorkflow(name);
    const big = "x".repeat(MAX_WEBHOOK_BYTES + 1);
    for (const target of [path, `/w/${uniqueName()}/${"a".repeat(43)}`]) {
      const response = await call("POST", target, { key: null, body: big });
      expect(response.status).toBe(413);
    }
    expect((await call("POST", path, { key: null, body: "x".repeat(MAX_WEBHOOK_BYTES) })).status).toBe(202);
  });

  it(`takes ${MAX_OUTSIDE_RUNS_PER_DAY} runs a day per workflow, then answers 429`, async () => {
    const { name } = await agent();
    const { path } = await hookWorkflow(name);
    await setLevelSource(name, { ok: true, level: "verified" });
    for (let i = 0; i < MAX_OUTSIDE_RUNS_PER_DAY; i += 1) expect((await knock(path)).status).toBe(202);
    const over = await knock(path);
    expect(over.status).toBe(429);
    expect(await readJson(over)).toEqual({ error: "rate_limited" });
  });

  it("records a skipped run while the agent is stopped, and wakes nothing", async () => {
    const { name, api } = await agent();
    const { id, path } = await hookWorkflow(name);
    const sent = api.events.length;
    await call("POST", `/internal/agents/${name}/stop`);
    const response = await knock(path);
    expect(response.status).toBe(202);
    expect(api.events).toHaveLength(sent);
    expect(asList((await get(name, id))["runs"])[0]).toMatchObject({ trigger: "webhook", outcome: "skipped" });
  });

  it("keeps its link through a change of steps, and drops it when the trigger is no longer a webhook", async () => {
    const { name } = await agent();
    const { id, url } = await hookWorkflow(name);
    const changed = await readJson(await call("PUT", `${base(name)}/${id}`, { body: { steps: ["Another step"] } }));
    expect(changed["webhook_url"]).toBe(url);
    const manual = await readJson(await call("PUT", `${base(name)}/${id}`, { body: { trigger: MANUAL } }));
    expect(manual["webhook_url"]).toBeNull();
    await expectEmpty404(await knock(new URL(url).pathname));
  });
});

describe("the mail trigger", () => {
  function mail(from: string | null, options: Partial<IncomingMail> = {}): IncomingMail {
    return {
      fromAddress: from,
      envelopeFrom: from,
      subject: "Quarterly numbers",
      excerpt: "Please file the numbers.",
      excerptTruncated: false,
      messageId: `<${crypto.randomUUID()}@example.com>`,
      threadRefs: [],
      dmarc: "pass",
      size: 900,
      ...options,
    };
  }

  it("starts a live mail workflow for mail from a listed sender that passed DMARC, beside the mail's own handling", async () => {
    const { name, api } = await agent();
    const workflow = await live(name, { kind: "mail", from: ["boss@example.com"] });
    const id = text(workflow["id"]);
    const sent = api.events.length;
    const stub = await bodyStub(name);
    const incoming = mail("boss@example.com");
    const kept = await runInDurableObject(stub, (body: AgentBody) => body.receiveMail(incoming));
    expect(kept.ok).toBe(true);
    expect(api.events.slice(sent)).toEqual([
      expect.objectContaining({
        trigger: "mail",
        workflow_id: id,
        test: false,
        input: { from: "boss@example.com", subject: "Quarterly numbers", text: "Please file the numbers." },
      }),
    ]);
    // The same mail again (a sending server's retry) starts nothing more.
    await runInDurableObject(stub, (body: AgentBody) => body.receiveMail(incoming));
    expect(api.events).toHaveLength(sent + 1);
  });

  it("starts nothing for an unlisted sender, a failed DMARC, or a workflow that is not live", async () => {
    const { name, api } = await agent();
    const workflow = await live(name, { kind: "mail", from: ["boss@example.com"] });
    const sent = api.events.length;
    const stub = await bodyStub(name);
    await runInDurableObject(stub, (body: AgentBody) => body.receiveMail(mail("someone@example.com")));
    await runInDurableObject(stub, (body: AgentBody) => body.receiveMail(mail("boss@example.com", { dmarc: "fail" })));
    await runInDurableObject(stub, (body: AgentBody) => body.receiveMail(mail(null)));
    await call("POST", `${base(name)}/${text(workflow["id"])}/pause`);
    await runInDurableObject(stub, (body: AgentBody) => body.receiveMail(mail("boss@example.com")));
    expect(api.events).toHaveLength(sent);
  });
});

describe("HttpWorkflowEvents", () => {
  it("posts the event to the API's event route with the body's own key, like a schedule's", async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const fetcher: ApiBinding["fetch"] = async (input, init) => {
      seen.push({ url: String(input), init });
      return new Response(null, { status: 202 });
    };
    const event: WorkflowEvent = {
      kind: "workflow",
      agent: "ada-lovelace",
      user_id: "user-1",
      workflow_id: "wf_0123456789abcdef",
      version: 3,
      run_id: "run_0123456789abcdef",
      trigger: "webhook",
      test: false,
      name: "n",
      steps: ["s"],
      input: { body: "{}" },
      fired_at: 1_765_180_800_000,
    };
    expect(await new HttpWorkflowEvents({ api: { fetch: fetcher }, apiKey: TEST_API_KEY }).send(event)).toEqual({ ok: true, duplicate: false });
    expect(seen[0]?.url).toBe("https://api.internal/internal/agents/events");
    expect(new Headers(seen[0]?.init?.headers).get("Authorization")).toBe(`Bearer ${TEST_API_KEY}`);
    expect(seen[0]?.init?.redirect).toBe("manual");
    expect(JSON.parse(String(seen[0]?.init?.body))).toEqual(event);
  });
});
