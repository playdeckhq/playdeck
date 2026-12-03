import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { AgentBody } from "../src/body";
import type { ApiBinding } from "../src/level-source";
import {
  HttpScheduleEvents,
  MAX_SCHEDULES,
  MAX_TASK_CHARS,
  cronFor,
  parseSchedule,
  parseUtcMoment,
  type Delivery,
  type ScheduleEvent,
} from "../src/schedules";
import { TEST_API_KEY } from "./fixtures";
import { bodyStub, call, makeAgent, readJson, setLevelSource, until } from "./helpers";

type FetchLike = ApiBinding["fetch"];

const HOUR = 3_600_000;

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function createRoute(name: string, body: unknown): Promise<Response> {
  return call("POST", `/internal/agents/${name}/schedules`, { body });
}

function listRoute(name: string): Promise<Response> {
  return call("GET", `/internal/agents/${name}/schedules`);
}

function deleteRoute(name: string, id: string): Promise<Response> {
  return call("DELETE", `/internal/agents/${name}/schedules/${id}`);
}

function pushLevel(name: string, level: string): Promise<Response> {
  return call("POST", `/internal/agents/${name}/level`, { body: { level } });
}

async function listed(name: string): Promise<Record<string, unknown>[]> {
  const response = await listRoute(name);
  expect(response.status).toBe(200);
  const body = await readJson(response);
  const schedules = body["schedules"];
  if (!Array.isArray(schedules)) throw new Error("expected a list of schedules");
  return schedules.map((item: unknown) => {
    if (typeof item !== "object" || item === null) throw new Error("expected a schedule");
    return Object.fromEntries(Object.entries(item));
  });
}

async function created(name: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await createRoute(name, body);
  expect(response.status).toBe(201);
  const answer = await readJson(response);
  const schedule = answer["schedule"];
  if (typeof schedule !== "object" || schedule === null) throw new Error("expected a schedule");
  return Object.fromEntries(Object.entries(schedule));
}

function idOf(schedule: Record<string, unknown>): string {
  const id = schedule["id"];
  if (typeof id !== "string") throw new Error("expected an id");
  return id;
}

/** The scheduler's jobs that belong to the owner's schedules, as the SDK lists them. */
async function scheduleJobs(name: string): Promise<{ callback: string; payload: unknown; time: number }[]> {
  return runInDurableObject(await bodyStub(name), async (body: AgentBody) =>
    (await body.listSchedules())
      .filter((job) => job.callback === "onOwnerScheduleDue" || job.callback === "onOwnerScheduleRetry")
      .map((job) => ({ callback: job.callback, payload: job.payload, time: job.time })),
  );
}

interface FakeApi {
  readonly events: ScheduleEvent[];
  answer: Delivery;
}

/** Stands in for the API's event route until the body is evicted, as setLevelSource does for the level route. */
async function fakeEvents(name: string, answer: Delivery = { ok: true, duplicate: false }): Promise<FakeApi> {
  const fake: FakeApi = { events: [], answer };
  await runInDurableObject(await bodyStub(name), (body: AgentBody) => {
    body.scheduleEvents = {
      send: async (event) => {
        fake.events.push(event);
        return fake.answer;
      },
    };
  });
  return fake;
}

const DAILY = { kind: "daily", time: "07:30" } as const;

describe("schedule routes", () => {
  it("creates, lists and deletes the owner's schedules", async () => {
    const { name } = await makeAgent();
    const at = iso(Date.now() + 2 * HOUR);
    const once = await created(name, { task: "  Send me the weather  ", when: { kind: "once", at } });
    expect(once).toMatchObject({ task: "Send me the weather", when: { kind: "once", at }, last_run_at: null, last_outcome: null });
    expect(once["next_run_at"]).toBe(Math.floor(Date.parse(at) / 1000) * 1000);
    expect(typeof once["created_at"]).toBe("number");

    const daily = await created(name, { task: "Summarise my inbox", when: DAILY });
    expect(daily).toMatchObject({ task: "Summarise my inbox", when: DAILY });
    // The next 07:30 UTC: the Worker's clock is UTC, so the SDK's cron fires at the time the owner was shown.
    const now = new Date();
    let next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 7, 30);
    if (next <= now.getTime()) next += 24 * HOUR;
    expect(daily["next_run_at"]).toBe(next);

    expect((await listed(name)).map(idOf)).toEqual([idOf(once), idOf(daily)]);
    expect(await scheduleJobs(name)).toHaveLength(2);

    const removed = await deleteRoute(name, idOf(once));
    expect(await readJson(removed)).toEqual({ name, id: idOf(once), removed: true });
    // A delete sent twice is not an error, and never a 404 (which the API would read as "no such agent").
    const again = await deleteRoute(name, idOf(once));
    expect(again.status).toBe(200);
    expect(await readJson(again)).toEqual({ name, id: idOf(once), removed: false });
    expect((await listed(name)).map(idOf)).toEqual([idOf(daily)]);
    expect(await scheduleJobs(name)).toEqual([expect.objectContaining({ callback: "onOwnerScheduleDue", payload: { scheduleId: idOf(daily) } })]);
  });

  it("keeps the task out of the SDK's job, which names the schedule only", async () => {
    const { name } = await makeAgent();
    const schedule = await created(name, { task: "a private errand", when: DAILY });
    const jobs = await scheduleJobs(name);
    expect(jobs).toEqual([{ callback: "onOwnerScheduleDue", payload: { scheduleId: idOf(schedule) }, time: expect.any(Number) }]);
  });

  it.each([
    ["no task", { when: DAILY }, "task_invalid"],
    ["a blank task", { task: "   ", when: DAILY }, "task_invalid"],
    ["a task that is not text", { task: 42, when: DAILY }, "task_invalid"],
    ["a task with NUL", { task: "a\u0000b", when: DAILY }, "task_invalid"],
    ["a task with a lone surrogate", { task: "a\uD800b", when: DAILY }, "task_invalid"],
    ["a task too long", { task: "x".repeat(MAX_TASK_CHARS + 1), when: DAILY }, "task_invalid"],
    ["no when", { task: "t" }, "when_invalid"],
    ["a when that is text", { task: "t", when: "daily" }, "when_invalid"],
    ["an unknown kind", { task: "t", when: { kind: "hourly", time: "07:30" } }, "when_invalid"],
    ["a daily time past 23:59", { task: "t", when: { kind: "daily", time: "24:00" } }, "when_invalid"],
    ["a daily time with one digit", { task: "t", when: { kind: "daily", time: "7:30" } }, "when_invalid"],
    ["a daily time with seconds", { task: "t", when: { kind: "daily", time: "07:30:00" } }, "when_invalid"],
    ["a daily with an extra field", { task: "t", when: { kind: "daily", time: "07:30", at: "x" } }, "when_invalid"],
    ["a moment with an offset", { task: "t", when: { kind: "once", at: "2099-01-01T07:30:00+01:00" } }, "when_invalid"],
    ["a moment without a zone", { task: "t", when: { kind: "once", at: "2099-01-01T07:30:00" } }, "when_invalid"],
    ["a 30 February", { task: "t", when: { kind: "once", at: "2027-02-30T07:30:00Z" } }, "when_invalid"],
    ["a moment as a number", { task: "t", when: { kind: "once", at: Date.now() + HOUR } }, "when_invalid"],
    ["a moment in the past", { task: "t", when: { kind: "once", at: iso(Date.now() - HOUR) } }, "at_too_soon"],
    ["a moment 30 seconds ahead", { task: "t", when: { kind: "once", at: iso(Date.now() + 30_000) } }, "at_too_soon"],
    ["a moment 367 days ahead", { task: "t", when: { kind: "once", at: iso(Date.now() + 367 * 24 * HOUR) } }, "at_too_far"],
  ])("refuses %s", async (_label, body, error) => {
    const { name } = await makeAgent();
    const response = await createRoute(name, body);
    expect(response.status).toBe(400);
    expect(await readJson(response)).toEqual({ error });
    expect(await listed(name)).toEqual([]);
    expect(await scheduleJobs(name)).toEqual([]);
  });

  it("takes a task of exactly the longest length, counted in characters", async () => {
    const { name } = await makeAgent();
    // Each of these is one character and two UTF-16 units, so a count in units would refuse it.
    const task = "\u{1F600}".repeat(MAX_TASK_CHARS);
    expect((await created(name, { task, when: DAILY }))["task"]).toBe(task);
  });

  it("refuses a malformed schedule id, an unknown agent and a call without the body key", async () => {
    const { name } = await makeAgent();
    const bad = await deleteRoute(name, "not-an-id");
    expect(bad.status).toBe(400);
    expect(await readJson(bad)).toEqual({ error: "schedule_id_invalid" });
    const upper = await deleteRoute(name, crypto.randomUUID().toUpperCase());
    expect(upper.status).toBe(400);

    for (const response of [
      await listRoute("nobody-here"),
      await createRoute("nobody-here", { task: "t", when: DAILY }),
      await deleteRoute("nobody-here", crypto.randomUUID()),
    ]) {
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("");
    }
    for (const [method, path] of [
      ["GET", `/internal/agents/${name}/schedules`],
      ["POST", `/internal/agents/${name}/schedules`],
      ["DELETE", `/internal/agents/${name}/schedules/${crypto.randomUUID()}`],
    ] as const) {
      const body = method === "POST" ? { body: { task: "t", when: DAILY } } : {};
      expect((await call(method, path, { key: null, ...body })).status).toBe(401);
    }
    expect(await listed(name)).toEqual([]);
  });

  it(`holds at most ${MAX_SCHEDULES} schedules, and a delete makes room`, async () => {
    const { name } = await makeAgent();
    const ids: string[] = [];
    for (let i = 0; i < MAX_SCHEDULES; i += 1) ids.push(idOf(await created(name, { task: `task ${i}`, when: DAILY })));
    const over = await createRoute(name, { task: "one too many", when: DAILY });
    expect(over.status).toBe(409);
    expect(await readJson(over)).toEqual({ error: "schedule_limit" });
    expect(await scheduleJobs(name)).toHaveLength(MAX_SCHEDULES);

    await deleteRoute(name, ids[0] ?? "");
    expect((await createRoute(name, { task: "now it fits", when: DAILY })).status).toBe(201);
  });

  it("never passes the limit when creates arrive together", async () => {
    const { name } = await makeAgent();
    const responses = await Promise.all(
      Array.from({ length: MAX_SCHEDULES + 5 }, (_unused, i) => createRoute(name, { task: `task ${i}`, when: DAILY })),
    );
    const statuses = responses.map((response) => response.status);
    expect(statuses.filter((status) => status === 201)).toHaveLength(MAX_SCHEDULES);
    expect(statuses.filter((status) => status === 409)).toHaveLength(5);
    expect(await listed(name)).toHaveLength(MAX_SCHEDULES);
    expect(await scheduleJobs(name)).toHaveLength(MAX_SCHEDULES);
  });

  it("refuses a new schedule while stopped (423) and once off (410), and still lists and deletes", async () => {
    const { name } = await makeAgent();
    const kept = await created(name, { task: "kept", when: DAILY });

    await call("POST", `/internal/agents/${name}/stop`);
    const stopped = await createRoute(name, { task: "t", when: DAILY });
    expect(stopped.status).toBe(423);
    expect(await readJson(stopped)).toEqual({ error: "stopped" });
    expect((await listed(name)).map(idOf)).toEqual([idOf(kept)]);
    await call("POST", `/internal/agents/${name}/resume`);

    expect((await pushLevel(name, "off")).status).toBe(200);
    const off = await createRoute(name, { task: "t", when: DAILY });
    expect(off.status).toBe(410);
    expect(await readJson(off)).toEqual({ error: "off" });
    expect((await deleteRoute(name, idOf(kept))).status).toBe(200);
    expect(await listed(name)).toEqual([]);
  });

  it("refuses below a verified owner, asking the API again before it does", async () => {
    const { name } = await makeAgent();
    expect((await pushLevel(name, "visitor")).status).toBe(200);
    await setLevelSource(name, { ok: true, level: "visitor" });
    const refused = await createRoute(name, { task: "t", when: DAILY });
    expect(refused.status).toBe(403);
    expect(await readJson(refused)).toEqual({ error: "level" });

    // The owner proved more since the body last heard: the re-check finds it and the schedule is made.
    await setLevelSource(name, { ok: true, level: "verified" });
    expect((await createRoute(name, { task: "t", when: DAILY })).status).toBe(201);
  });
});

describe("a due schedule", () => {
  it("fires on the body's alarm, posts the event, and a one-time schedule is removed after its run", async () => {
    const { name, userId } = await makeAgent();
    const api = await fakeEvents(name);
    const stub = await bodyStub(name);
    // Made with a clock two minutes behind, so it is already due when the alarm runs.
    const at = Date.now() - 30_000;
    const made = await runInDurableObject(stub, (body: AgentBody) =>
      body.createOwnerSchedule({ task: "Check the build", when: { kind: "once", at: iso(at) } }, at - 90_000),
    );
    if (!made.ok) throw new Error(`create refused: ${made.reason}`);

    await runDurableObjectAlarm(stub);
    await until(() => api.events.length === 1, "the event");
    expect(api.events[0]).toEqual({
      user_id: userId,
      name,
      kind: "schedule",
      schedule_id: made.schedule.id,
      task: "Check the build",
      fired_at: iso(Math.floor(at / 1000) * 1000),
    });
    expect(await listed(name)).toEqual([]);
    expect(await scheduleJobs(name)).toEqual([]);
  });

  it("answers its own schedule route while the event is on the way, as the API's check of the schedule needs", async () => {
    const { name } = await makeAgent();
    const stub = await bodyStub(name);
    const seen: { status: number; ids: string[] }[] = [];
    await runInDurableObject(stub, (body: AgentBody) => {
      body.scheduleEvents = {
        // The API reads the owner's schedules back from the body before it runs one (api/agent_events.py).
        send: async (event) => {
          const response = await listRoute(event.name);
          const answer = await readJson(response);
          const schedules = Array.isArray(answer["schedules"]) ? answer["schedules"] : [];
          seen.push({ status: response.status, ids: schedules.map((item: { id?: unknown }) => String(item.id)) });
          return { ok: true, duplicate: false };
        },
      };
    });
    const at = Date.now() - 30_000;
    const made = await runInDurableObject(stub, (body: AgentBody) =>
      body.createOwnerSchedule({ task: "Check the build", when: { kind: "once", at: iso(at) } }, at - 90_000),
    );
    if (!made.ok) throw new Error(`create refused: ${made.reason}`);

    await runDurableObjectAlarm(stub);
    await until(() => seen.length === 1, "the API's read-back");
    expect(seen).toEqual([{ status: 200, ids: [made.schedule.id] }]);
    expect(await listed(name)).toEqual([]);
  });

  it("keeps a daily schedule after its run, with when and how it ran", async () => {
    const { name } = await makeAgent();
    const api = await fakeEvents(name);
    const id = idOf(await created(name, { task: "Daily digest", when: DAILY }));
    const dueAt = Date.now();
    const outcome = await runInDurableObject(await bodyStub(name), (body: AgentBody) => body.runOwnerSchedule(id, dueAt, 1));
    expect(outcome).toBe("sent");
    expect(api.events).toHaveLength(1);
    expect(api.events[0]?.fired_at).toBe(iso(dueAt));
    const [schedule] = await listed(name);
    expect(schedule).toMatchObject({ id, last_outcome: "sent", next_run_at: expect.any(Number) });
    expect(schedule?.["last_run_at"]).toEqual(expect.any(Number));
    expect(await scheduleJobs(name)).toHaveLength(1);
  });

  it("is refused while stopped, and the API is never asked", async () => {
    const { name } = await makeAgent();
    const api = await fakeEvents(name);
    const daily = idOf(await created(name, { task: "daily", when: DAILY }));
    const once = idOf(await created(name, { task: "once", when: { kind: "once", at: iso(Date.now() + HOUR) } }));
    await call("POST", `/internal/agents/${name}/stop`);

    const stub = await bodyStub(name);
    for (const id of [daily, once]) {
      expect(await runInDurableObject(stub, (body: AgentBody) => body.runOwnerSchedule(id, Date.now(), 1))).toBe("stopped");
    }
    expect(api.events).toEqual([]);
    // A refused one-time schedule stays, with why it did not run, so the owner can see it.
    const schedules = await listed(name);
    expect(schedules.map((schedule) => schedule["last_outcome"])).toEqual(["stopped", "stopped"]);
  });

  it("is refused below a verified owner, after asking the API again, and looks once more a minute later", async () => {
    const { name } = await makeAgent();
    const api = await fakeEvents(name);
    const id = idOf(await created(name, { task: "daily", when: DAILY }));
    await setLevelSource(name, { ok: true, level: "visitor" });
    const stub = await bodyStub(name);
    const dueAt = Date.now();
    expect(await runInDurableObject(stub, (body: AgentBody) => body.runOwnerSchedule(id, dueAt, 1))).toBe("retrying");
    const retries = (await scheduleJobs(name)).filter((job) => job.callback === "onOwnerScheduleRetry");
    expect(retries.map((job) => job.payload)).toEqual([{ scheduleId: id, firedAtMs: dueAt }]);

    expect(await runInDurableObject(stub, (body: AgentBody) => body.runOwnerSchedule(id, dueAt, 2))).toBe("level");
    expect(api.events).toEqual([]);
    expect((await listed(name))[0]).toMatchObject({ id, last_outcome: "level" });
  });

  it("runs at its retry when the level read at the due time said visitor and the next says verified", async () => {
    // The API answers visitor when it cannot read the owner's registry record (power.level_of), so a database that is
    // down for a few seconds at the due time looks like an owner who is not verified.
    const { name } = await makeAgent();
    const api = await fakeEvents(name);
    const id = idOf(await created(name, { task: "once", when: { kind: "once", at: iso(Date.now() + HOUR) } }));
    const stub = await bodyStub(name);
    const dueAt = Date.now();
    await setLevelSource(name, { ok: true, level: "visitor" });
    expect(await runInDurableObject(stub, (body: AgentBody) => body.runOwnerSchedule(id, dueAt, 1))).toBe("retrying");
    expect((await listed(name))[0]).toMatchObject({ id, last_outcome: "retrying" });

    await setLevelSource(name, { ok: true, level: "verified" });
    await runInDurableObject(stub, async (body: AgentBody) => {
      const job = (await body.listSchedules()).find((each) => each.callback === "onOwnerScheduleRetry");
      if (job === undefined) throw new Error("no retry job");
      await body.onOwnerScheduleRetry(job.payload, job);
      await body.cancelSchedule(job.id);
    });
    expect(api.events.map((event) => event.fired_at)).toEqual([iso(dueAt)]);
    expect(await listed(name)).toEqual([]);
  });

  it("is refused once off, and every schedule of the agent goes with its jobs", async () => {
    const { name } = await makeAgent();
    const api = await fakeEvents(name);
    const first = idOf(await created(name, { task: "first", when: DAILY }));
    await created(name, { task: "second", when: { kind: "once", at: iso(Date.now() + HOUR) } });
    expect((await pushLevel(name, "off")).status).toBe(200);
    expect(await runInDurableObject(await bodyStub(name), (body: AgentBody) => body.runOwnerSchedule(first, Date.now(), 1))).toBe("off");
    expect(api.events).toEqual([]);
    expect(await listed(name)).toEqual([]);
    expect(await scheduleJobs(name)).toEqual([]);
  });

  it("is refused when the re-check reads off, even though the body still had the agent on", async () => {
    const { name } = await makeAgent();
    const api = await fakeEvents(name);
    const id = idOf(await created(name, { task: "daily", when: DAILY }));
    await setLevelSource(name, { ok: true, level: "off" });
    expect(await runInDurableObject(await bodyStub(name), (body: AgentBody) => body.runOwnerSchedule(id, Date.now(), 1))).toBe("off");
    expect(api.events).toEqual([]);
  });

  it("retries a failed delivery once, with the same due moment, then records it failed", async () => {
    const { name } = await makeAgent();
    const api = await fakeEvents(name, { ok: false, refused: false, retryable: true, reason: "status_503" });
    const id = idOf(await created(name, { task: "once", when: { kind: "once", at: iso(Date.now() + HOUR) } }));
    const stub = await bodyStub(name);
    const dueAt = Date.now();
    expect(await runInDurableObject(stub, (body: AgentBody) => body.runOwnerSchedule(id, dueAt, 1))).toBe("retrying");
    expect((await listed(name))[0]).toMatchObject({ id, last_outcome: "retrying" });

    const retries = (await scheduleJobs(name)).filter((job) => job.callback === "onOwnerScheduleRetry");
    expect(retries).toHaveLength(1);
    expect(retries[0]?.payload).toEqual({ scheduleId: id, firedAtMs: dueAt });
    // A minute out, past a deploy's minute of 503s.
    expect((retries[0]?.time ?? 0) * 1000).toBeGreaterThan(Date.now() + 50_000);

    // The retry job's own callback, as the SDK would run it.
    await runInDurableObject(stub, async (body: AgentBody) => {
      const job = (await body.listSchedules()).find((each) => each.callback === "onOwnerScheduleRetry");
      if (job === undefined) throw new Error("no retry job");
      await body.onOwnerScheduleRetry(job.payload, job);
      await body.cancelSchedule(job.id);
    });
    expect(api.events.map((event) => event.fired_at)).toEqual([iso(dueAt), iso(dueAt)]);
    // No third try: the outcome is kept, and the one-time schedule stays so the owner sees it failed.
    expect((await scheduleJobs(name)).filter((job) => job.callback === "onOwnerScheduleRetry")).toEqual([]);
    expect((await listed(name))[0]).toMatchObject({ id, last_outcome: "failed" });
  });

  it("removes a one-time schedule whose retry was delivered", async () => {
    const { name } = await makeAgent();
    const api = await fakeEvents(name, { ok: false, refused: false, retryable: true, reason: "timeout" });
    const id = idOf(await created(name, { task: "once", when: { kind: "once", at: iso(Date.now() + HOUR) } }));
    const stub = await bodyStub(name);
    const dueAt = Date.now();
    expect(await runInDurableObject(stub, (body: AgentBody) => body.runOwnerSchedule(id, dueAt, 1))).toBe("retrying");
    api.answer = { ok: true, duplicate: false };
    expect(await runInDurableObject(stub, (body: AgentBody) => body.runOwnerSchedule(id, dueAt, 2))).toBe("sent");
    expect(await listed(name)).toEqual([]);
  });

  it("does not retry a refusal the API will repeat", async () => {
    const { name } = await makeAgent();
    await fakeEvents(name, { ok: false, refused: false, retryable: false, reason: "status_400" });
    const id = idOf(await created(name, { task: "daily", when: DAILY }));
    expect(await runInDurableObject(await bodyStub(name), (body: AgentBody) => body.runOwnerSchedule(id, Date.now(), 1))).toBe("failed");
    expect((await scheduleJobs(name)).filter((job) => job.callback === "onOwnerScheduleRetry")).toEqual([]);
    expect((await listed(name))[0]).toMatchObject({ id, last_outcome: "failed" });
  });

  it("tries the API's own level refusal once more, then records it as level", async () => {
    const { name } = await makeAgent();
    const api = await fakeEvents(name, { ok: false, refused: true, retryable: true, reason: "status_403" });
    const id = idOf(await created(name, { task: "daily", when: DAILY }));
    const stub = await bodyStub(name);
    const dueAt = Date.now();
    expect(await runInDurableObject(stub, (body: AgentBody) => body.runOwnerSchedule(id, dueAt, 1))).toBe("retrying");
    expect((await scheduleJobs(name)).filter((job) => job.callback === "onOwnerScheduleRetry")).toHaveLength(1);
    expect(await runInDurableObject(stub, (body: AgentBody) => body.runOwnerSchedule(id, dueAt, 2))).toBe("level");
    expect(api.events.map((event) => event.fired_at)).toEqual([iso(dueAt), iso(dueAt)]);
    expect((await listed(name))[0]).toMatchObject({ id, last_outcome: "level" });
  });

  it("does not run a retry once Stop now is pressed", async () => {
    const { name } = await makeAgent();
    const api = await fakeEvents(name, { ok: false, refused: false, retryable: true, reason: "network" });
    const id = idOf(await created(name, { task: "daily", when: DAILY }));
    const stub = await bodyStub(name);
    expect(await runInDurableObject(stub, (body: AgentBody) => body.runOwnerSchedule(id, Date.now(), 1))).toBe("retrying");
    await call("POST", `/internal/agents/${name}/stop`);
    expect(await runInDurableObject(stub, (body: AgentBody) => body.runOwnerSchedule(id, Date.now(), 2))).toBe("stopped");
    expect(api.events).toHaveLength(1);
  });

  it("cancels a leftover job whose schedule is gone, and sends nothing", async () => {
    const { name } = await makeAgent();
    const api = await fakeEvents(name);
    const stub = await bodyStub(name);
    const orphan = crypto.randomUUID();
    await runInDurableObject(stub, (body: AgentBody) => body.schedule(3600, "onOwnerScheduleDue", { scheduleId: orphan }));
    expect(await scheduleJobs(name)).toHaveLength(1);
    expect(await runInDurableObject(stub, (body: AgentBody) => body.runOwnerSchedule(orphan, Date.now(), 1))).toBeNull();
    expect(api.events).toEqual([]);
    expect(await scheduleJobs(name)).toEqual([]);
  });
});

describe("schedules across a restart", () => {
  it("keeps every schedule and its next run when the body is evicted", async () => {
    const { name } = await makeAgent();
    const daily = await created(name, { task: "daily", when: DAILY });
    const once = await created(name, { task: "once", when: { kind: "once", at: iso(Date.now() + 3 * HOUR) } });
    const before = await listed(name);

    await evictDurableObject(await bodyStub(name));
    const after = await listed(name);
    expect(after).toEqual(before);
    expect(after.map(idOf)).toEqual([idOf(daily), idOf(once)]);
    expect(await scheduleJobs(name)).toHaveLength(2);
  });

  it("fires through the API binding after a restart, where the test API has no event route", async () => {
    const { name } = await makeAgent();
    const id = idOf(await created(name, { task: "daily", when: DAILY }));
    const stub = await bodyStub(name);
    await evictDurableObject(stub);
    // The real sender: the stand-in API answers 404 for the event route, which is not worth a retry.
    expect(await runInDurableObject(stub, (body: AgentBody) => body.runOwnerSchedule(id, Date.now(), 1))).toBe("failed");
    expect((await listed(name))[0]).toMatchObject({ id, last_outcome: "failed" });
  });
});

describe("parseSchedule", () => {
  const now = Date.UTC(2027, 0, 15, 12, 0, 0);

  it("reads a one-time moment, keeping it in UTC to the millisecond", () => {
    expect(parseSchedule("t", { kind: "once", at: "2027-01-15T13:00Z" }, now)).toEqual({
      ok: true,
      task: "t",
      when: { kind: "once", at: "2027-01-15T13:00:00.000Z" },
      atMs: Date.UTC(2027, 0, 15, 13, 0),
    });
    expect(parseUtcMoment("2027-01-15T13:00:00.5Z")).toBe(Date.UTC(2027, 0, 15, 13, 0, 0, 500));
    expect(parseUtcMoment("2027-01-15T13:00:00.05Z")).toBe(Date.UTC(2027, 0, 15, 13, 0, 0, 50));
  });

  it("takes exactly a minute ahead and exactly 366 days ahead, and nothing outside", () => {
    expect(parseSchedule("t", { kind: "once", at: iso(now + 60_000) }, now)).toMatchObject({ ok: true });
    expect(parseSchedule("t", { kind: "once", at: iso(now + 59_999) }, now)).toEqual({ ok: false, reason: "at_too_soon" });
    expect(parseSchedule("t", { kind: "once", at: iso(now + 366 * 24 * HOUR) }, now)).toMatchObject({ ok: true });
    expect(parseSchedule("t", { kind: "once", at: iso(now + 366 * 24 * HOUR + 1) }, now)).toEqual({ ok: false, reason: "at_too_far" });
  });

  it.each(["2027-13-01T00:00Z", "2027-02-29T00:00Z", "2027-01-01T24:00Z", "2027-01-01T00:60Z", "0099-01-01T00:00Z", "2027-1-1T00:00Z"])(
    "refuses %s, which is no real UTC moment",
    (at) => {
      expect(parseUtcMoment(at)).toBeNull();
    },
  );

  it("writes a daily time as the SDK's cron, minute first", () => {
    expect(cronFor("07:30")).toBe("30 7 * * *");
    expect(cronFor("00:00")).toBe("0 0 * * *");
    expect(cronFor("23:59")).toBe("59 23 * * *");
  });
});

describe("HttpScheduleEvents", () => {
  const event: ScheduleEvent = {
    user_id: "user-123",
    name: "ada-lovelace",
    kind: "schedule",
    schedule_id: crypto.randomUUID(),
    task: "Send me the weather",
    fired_at: "2027-01-15T07:30:00.000Z",
  };

  function sender(fetcher: FetchLike, options: { apiKey?: string | undefined; timeoutMs?: number } = {}): HttpScheduleEvents {
    const apiKey = "apiKey" in options ? options.apiKey : TEST_API_KEY;
    return new HttpScheduleEvents({ api: { fetch: fetcher }, apiKey, timeoutMs: options.timeoutMs ?? 3000 });
  }

  function answer(status: number): FetchLike {
    return async () => new Response(status === 204 ? null : "{}", { status });
  }

  it("posts the event to the API's event route with the body's own key, following no redirect", async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const fetcher: FetchLike = async (input, init) => {
      seen.push({ url: String(input), init });
      return new Response(JSON.stringify({ accepted: true }), { status: 202 });
    };
    expect(await sender(fetcher).send(event)).toEqual({ ok: true, duplicate: false });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://api.internal/internal/agents/events");
    expect(seen[0]?.init?.method).toBe("POST");
    expect(seen[0]?.init?.redirect).toBe("manual");
    const headers = new Headers(seen[0]?.init?.headers);
    expect(headers.get("Authorization")).toBe(`Bearer ${TEST_API_KEY}`);
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(JSON.parse(String(seen[0]?.init?.body))).toEqual(event);
  });

  it.each([
    [200, { ok: true, duplicate: true }],
    [403, { ok: false, refused: true, retryable: true, reason: "status_403" }],
    [503, { ok: false, refused: false, retryable: true, reason: "status_503" }],
    [500, { ok: false, refused: false, retryable: true, reason: "status_500" }],
    [429, { ok: false, refused: false, retryable: true, reason: "status_429" }],
    [302, { ok: false, refused: false, retryable: false, reason: "status_302" }],
    [400, { ok: false, refused: false, retryable: false, reason: "status_400" }],
    [401, { ok: false, refused: false, retryable: false, reason: "status_401" }],
    [404, { ok: false, refused: false, retryable: false, reason: "status_404" }],
  ])("reads a %i answer", async (status, delivery) => {
    expect(await sender(answer(status)).send(event)).toEqual(delivery);
  });

  it("can try again when the network fails, keeping the cause", async () => {
    const cause = new TypeError("connection refused");
    expect(await sender(async () => Promise.reject(cause)).send(event)).toMatchObject({
      ok: false,
      retryable: true,
      reason: "network",
      cause,
    });
  });

  it("gives up after its timeout, and can try again", async () => {
    const hang: FetchLike = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    expect(await sender(hang, { timeoutMs: 20 }).send(event)).toMatchObject({ ok: false, retryable: true, reason: "timeout" });
  });

  it("sends nothing without an API key, and does not try again", async () => {
    let called = false;
    const fetcher: FetchLike = async () => {
      called = true;
      return new Response(null, { status: 202 });
    };
    for (const apiKey of [undefined, ""]) {
      expect(await sender(fetcher, { apiKey }).send(event)).toEqual({ ok: false, refused: false, retryable: false, reason: "no_api_key" });
    }
    expect(called).toBe(false);
  });
});
