import type { CreateScheduleOutcome, OwnerSchedule } from "./body";
import { bodyOf, entryFor, type Handler, type RouteContext } from "./handlers";
import { field, json, notFound, readJsonObject, refuse } from "./http";
import { logError } from "./log";

/*
 * The owner's schedules (plan 4.8, S9), for the API's owner routes. Every one goes to the agent's body, which judges the
 * schedule (src/schedules.ts), keeps it and fires it. Answers use snake_case and are built field by field. Times are
 * ms since the epoch, except a one-time schedule's `when.at`, which stays the UTC moment the owner sent.
 */

/*
 * Matches a schedule id as crypto.randomUUID writes it: 8-4-4-4-12 lowercase hex digits. Nothing else is ever an id,
 * so anything else is refused before it reaches the body.
 */
const SCHEDULE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The directory row for a schedule route: unknown names are a 404, a half-made agent has no schedules yet. */
async function liveEntry(context: RouteContext): Promise<{ readonly name: string } | Response> {
  const entry = await entryFor(context);
  if (entry === null) return notFound();
  if (entry.state === "creating") return refuse(409, "not_ready");
  // A row marked off still goes to the body: it lists what is left, and refuses a new schedule with 410.
  return { name: entry.name };
}

function scheduleAnswer(schedule: OwnerSchedule): Record<string, unknown> {
  return {
    id: schedule.id,
    task: schedule.task,
    when: schedule.when.kind === "once" ? { kind: "once", at: schedule.when.at } : { kind: "daily", time: schedule.when.time },
    created_at: schedule.createdAt,
    last_run_at: schedule.lastRunAt,
    last_outcome: schedule.lastOutcome,
    next_run_at: schedule.nextRunAt,
  };
}

function createRefusal(reason: Extract<CreateScheduleOutcome, { ok: false }>["reason"]): Response {
  switch (reason) {
    case "task_invalid":
    case "when_invalid":
    case "at_too_soon":
    case "at_too_far":
      return refuse(400, reason);
    case "limit":
      return refuse(409, "schedule_limit");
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

export const createSchedule: Handler = async (context) => {
  const entry = await liveEntry(context);
  if (entry instanceof Response) return entry;
  const parsed = await readJsonObject(context.request);
  if (!parsed.ok) return parsed.response;
  const request = { task: field(parsed.value, "task"), when: field(parsed.value, "when") };
  let outcome: CreateScheduleOutcome;
  try {
    outcome = await (await bodyOf(context.env, entry.name)).createOwnerSchedule(request);
  } catch (error) {
    // The body took the row back out, so nothing was made. The error never carries the task.
    logError("schedule_create_failed", error, { name: entry.name });
    return refuse(503, "schedule_unavailable");
  }
  if (!outcome.ok) return createRefusal(outcome.reason);
  return json(201, { name: entry.name, schedule: scheduleAnswer(outcome.schedule) });
};

export const listSchedules: Handler = async (context) => {
  const entry = await liveEntry(context);
  if (entry instanceof Response) return entry;
  const outcome = await (await bodyOf(context.env, entry.name)).ownerSchedules();
  if (!outcome.ok) return refuse(409, "not_ready");
  return json(200, { name: entry.name, schedules: outcome.schedules.map(scheduleAnswer) });
};

/**
 * Removes one schedule. A schedule that is not there answers 200 with removed false, never 404: the API reads any 404
 * from the body as "no such agent", and a delete sent twice must not look like the agent went missing.
 */
export const deleteSchedule: Handler = async (context) => {
  const entry = await liveEntry(context);
  if (entry instanceof Response) return entry;
  const id = context.params["id"];
  if (id === undefined || !SCHEDULE_ID_PATTERN.test(id)) return refuse(400, "schedule_id_invalid");
  const outcome = await (await bodyOf(context.env, entry.name)).deleteOwnerSchedule(id);
  if (!outcome.ok) return refuse(409, "not_ready");
  return json(200, { name: entry.name, id, removed: outcome.removed });
};
