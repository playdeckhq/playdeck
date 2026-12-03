/**
 * The owner's scheduled tasks for their agent (services/api/api/agent_schedules.py). The API finds the owner's agent
 * from the sign-in, so nothing here names an agent.
 *
 * The agent's body keeps every time in UTC. The owner picks local times, so this module turns them into UTC on the way
 * out and back into local time for the page. A daily time is kept as one UTC time of day: where the clocks change for
 * summer, its local time moves by an hour with them.
 */
import { apiDelete, apiGet, apiPost } from "./api";

/** The body's limits (services/agents/src/schedules.ts). The server checks them again. */
export const MAX_TASK_CHARS = 2000;
export const MIN_LEAD_MS = 60_000;
export const MAX_LEAD_MS = 366 * 86_400_000;

export type ScheduleWhen = { kind: "once"; at: string } | { kind: "daily"; time: string };

/**
 * What the last time a task was due came to. sent: handed to the agent, which runs it. retrying: the hand-over failed
 * and is tried once more. failed: it did not get through. stopped, off, level: not run, and why.
 */
export type ScheduleOutcome = "sent" | "retrying" | "failed" | "stopped" | "off" | "level";

export interface Schedule {
  id: string;
  task: string;
  when: ScheduleWhen;
  /** Unix milliseconds, like every time below. */
  created_at: number;
  last_run_at: number | null;
  last_outcome: ScheduleOutcome | null;
  /** Null when it will not run again: a one-time task that was not run. */
  next_run_at: number | null;
}

export interface ScheduleList {
  name: string;
  /** How many tasks the agent may hold. */
  limit: number;
  /** Oldest first. */
  schedules: Schedule[];
}

// ── Calls ───────────────────────────────────────────────────────────

export function getSchedules(): Promise<ScheduleList> {
  return apiGet<ScheduleList>("/api/agent/schedules", { noCache: true });
}

export function addSchedule(task: string, when: ScheduleWhen): Promise<{ name: string; schedule: Schedule }> {
  return apiPost<{ name: string; schedule: Schedule }>("/api/agent/schedules", { task, when });
}

export function removeSchedule(id: string): Promise<{ name: string; id: string; removed: boolean }> {
  return apiDelete<{ name: string; id: string; removed: boolean }>(`/api/agent/schedules/${encodeURIComponent(id)}`);
}

// ── Checks before sending ───────────────────────────────────────────

/** A task's length as the body counts it: characters (code points), so an emoji is one, not two. */
export function taskLength(task: string): number {
  return [...task.trim()].length;
}

/* Matches a date as <input type="date"> gives it, YYYY-MM-DD, capturing year, month and day. */
const DATE_INPUT = /^(\d{4})-(\d{2})-(\d{2})$/;
/* Matches a time as <input type="time"> gives it, HH:MM with optional seconds, capturing hour and minute. */
const TIME_INPUT = /^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d(?:\.\d+)?)?$/;

function timeParts(time: string): { hour: number; minute: number } | null {
  const match = TIME_INPUT.exec(time);
  return match === null ? null : { hour: Number(match[1]), minute: Number(match[2]) };
}

/**
 * A local date and time from the form, as the UTC moment the body takes. Null when it is no real local time: a date
 * that does not exist, or the hour skipped when the clocks go forward.
 */
export function localMoment(date: string, time: string): Date | null {
  const day = DATE_INPUT.exec(date);
  const clock = timeParts(time);
  if (day === null || clock === null) return null;
  const [year, month, dayOfMonth] = [Number(day[1]), Number(day[2]), Number(day[3])];
  const moment = new Date(year, month - 1, dayOfMonth, clock.hour, clock.minute);
  // The Date constructor rolls a missing date or a skipped hour into the next one; reading the parts back catches it.
  const same =
    moment.getFullYear() === year &&
    moment.getMonth() === month - 1 &&
    moment.getDate() === dayOfMonth &&
    moment.getHours() === clock.hour &&
    moment.getMinutes() === clock.minute;
  return same ? moment : null;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** A local time of day as the UTC time of day the body keeps, by the clock's offset on `on` (today by default). */
export function utcTimeOfDay(time: string, on: Date = new Date()): string | null {
  const clock = timeParts(time);
  if (clock === null) return null;
  const moment = new Date(on.getFullYear(), on.getMonth(), on.getDate(), clock.hour, clock.minute);
  return `${pad(moment.getUTCHours())}:${pad(moment.getUTCMinutes())}`;
}

/** The form's fields for a new task. */
export interface ScheduleForm {
  task: string;
  kind: ScheduleWhen["kind"];
  /** YYYY-MM-DD, local. Used for a one-time task. */
  date: string;
  /** HH:MM, local. */
  time: string;
}

export type FormCheck = { ok: true; task: string; when: ScheduleWhen } | { ok: false; problem: string };

/** What the form would send, or why it cannot be sent yet. `now` is the browser's clock. */
export function checkForm(form: ScheduleForm, now: number): FormCheck {
  const task = form.task.trim();
  if (task === "") return { ok: false, problem: "Write what your agent should do." };
  if (task.includes("\0") || taskLength(task) > MAX_TASK_CHARS) {
    return { ok: false, problem: `A task is at most ${MAX_TASK_CHARS} characters.` };
  }
  if (form.kind === "daily") {
    const time = utcTimeOfDay(form.time);
    if (time === null) return { ok: false, problem: "Pick a time of day." };
    return { ok: true, task, when: { kind: "daily", time } };
  }
  const moment = localMoment(form.date, form.time);
  if (moment === null) return { ok: false, problem: "Pick a date and a time that exist on your clock." };
  const lead = moment.getTime() - now;
  if (lead < MIN_LEAD_MS) return { ok: false, problem: "Pick a time at least a minute from now." };
  if (lead > MAX_LEAD_MS) return { ok: false, problem: "Pick a time within a year from now." };
  return { ok: true, task, when: { kind: "once", at: moment.toISOString() } };
}

// ── Words ───────────────────────────────────────────────────────────

/** The viewer's time zone by name, for the line that says times are local. Null when the browser does not say. */
export function localZoneName(): string | null {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return typeof zone === "string" && zone !== "" ? zone : null;
}

export function momentWords(ms: number): string {
  return new Date(ms).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

/** A UTC time of day as the viewer's local time of day today. */
export function dailyTimeWords(time: string, on: Date = new Date()): string {
  const clock = timeParts(time);
  if (clock === null) return time;
  const moment = new Date(Date.UTC(on.getUTCFullYear(), on.getUTCMonth(), on.getUTCDate(), clock.hour, clock.minute));
  return moment.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function whenWords(when: ScheduleWhen): string {
  if (when.kind === "daily") return `Every day at ${dailyTimeWords(when.time)}`;
  const at = Date.parse(when.at);
  return Number.isNaN(at) ? "Once" : `Once, ${momentWords(at)}`;
}

export const OUTCOME_WORDS: Record<ScheduleOutcome, { words: string; pill: string }> = {
  sent: { words: "Handed to your agent", pill: "pd-pill pd-pill--ok" },
  retrying: { words: "Trying again", pill: "pd-pill pd-pill--wait" },
  failed: { words: "Did not get through", pill: "pd-pill pd-pill--stop" },
  stopped: { words: "Not run: your agent was stopped", pill: "pd-pill pd-pill--stop" },
  off: { words: "Not run: your agent is switched off", pill: "pd-pill pd-pill--stop" },
  level: { words: "Not run: verify as the owner", pill: "pd-pill pd-pill--stop" },
};

const OUTCOMES: ReadonlySet<string> = new Set(Object.keys(OUTCOME_WORDS));

export function isOutcome(value: unknown): value is ScheduleOutcome {
  return typeof value === "string" && OUTCOMES.has(value);
}

/** Today's date and the next whole hour on the viewer's clock, to start the form from. */
export function formStart(now: Date = new Date()): Pick<ScheduleForm, "date" | "time"> {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + 1);
  return { date: `${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}`, time: `${pad(next.getHours())}:00` };
}
