/**
 * The owner's schedules (plan 4.8, stage S9): what a schedule may be, and the event a due schedule sends to the API.
 * The body keeps each schedule and fires it with the Agents SDK's own scheduler (AgentBody.createOwnerSchedule); this
 * module holds the rules and the sender, so the routes and the body judge every input the same way.
 *
 * A schedule fires one of two ways:
 *
 * - once, at a moment given in UTC, at least a minute and at most 366 days ahead;
 * - daily, at a time of day in UTC (HH:MM), as the cron "M H * * *".
 *
 * Decision: the only repeat is "daily at HH:MM UTC". Every fire is a whole turn of the brain on the owner's model
 * budget, so repeats that run with nobody asking are held to at most MAX_SCHEDULES fires a day; "every N hours" would
 * allow 480. That is not a cap on fires in a day: only the schedules held at once are counted, and a one-time schedule
 * is removed once its event is delivered, which frees its place. Each one-time fire therefore takes a create of its
 * own from the owner, as a chat message does, and nothing here counts fires per day. A wall-clock time does not drift
 * the way an interval re-armed after each run does, and the app needs one time field for it. The SDK's cron reads the
 * clock in local time (cron-schedule, getHours), and a Worker's local time is UTC.
 */

import { DEFAULT_TIMEOUT_MS, type ApiBinding } from "./level-source";

/** Schedules per agent, counted in the body's own table. */
export const MAX_SCHEDULES = 20;
/** A task's length in Unicode code points, the unit the API counts in too (Python's len). */
export const MAX_TASK_CHARS = 2000;
/*
 * A one-time schedule is at least a minute ahead, so it never fires before the owner's own page has shown it, and at
 * most 366 days ahead (a leap year), so nothing waits on a body for longer than a year.
 */
export const MIN_LEAD_MS = 60_000;
export const MAX_LEAD_MS = 366 * 86_400_000;
/*
 * A fire that failed for a reason that can pass is tried once more, this long after. A deploy of the API answers 503
 * for about a minute (plan 4.12), and a retry seconds later would meet the same deploy.
 */
export const RETRY_DELAY_SECONDS = 60;

export type ScheduleWhen =
  /** `at` is the moment as toISOString writes it: UTC, milliseconds, Z. */
  | { readonly kind: "once"; readonly at: string }
  /** `time` is HH:MM on the 24-hour clock, in UTC. */
  | { readonly kind: "daily"; readonly time: string };

/**
 * What the last fire of a schedule came to. sent: the API took the event. retrying: it did not, or the level read
 * below verified, and one more try is set. failed: it did not, and there is no try left. stopped, off, level: the body
 * refused before asking the API (Stop now, switched off, below a verified owner on the last try); level also when the
 * API refused on the last try.
 */
export const SCHEDULE_OUTCOMES = ["sent", "retrying", "failed", "stopped", "off", "level"] as const;
export type ScheduleOutcome = (typeof SCHEDULE_OUTCOMES)[number];

const OUTCOME_SET: ReadonlySet<string> = new Set(SCHEDULE_OUTCOMES);

function isOutcome(value: string): value is ScheduleOutcome {
  return OUTCOME_SET.has(value);
}

export function parseOutcome(value: unknown): ScheduleOutcome | null {
  return typeof value === "string" && isOutcome(value) ? value : null;
}

export type ScheduleInputProblem = "task_invalid" | "when_invalid" | "at_too_soon" | "at_too_far";

export interface ScheduleSpec {
  readonly task: string;
  readonly when: ScheduleWhen;
  /** The moment of a one-time schedule, in ms. */
  readonly atMs: number | null;
}

export type ParsedSchedule = ({ readonly ok: true } & ScheduleSpec) | { readonly ok: false; readonly reason: ScheduleInputProblem };

/*
 * Matches a UTF-16 surrogate that is not half of a pair. JSON can carry one, but UTF-8 cannot, so neither the API nor
 * the model could take a task that holds one.
 */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Text as kept: trimmed, not blank, no NUL, no lone surrogate, at most `maxChars` code points. */
export function parseText(value: unknown, maxChars: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text === "" || text.includes("\0") || LONE_SURROGATE.test(text)) return null;
  return [...text].length <= maxChars ? text : null;
}

/** The task as kept: trimmed, not blank, no NUL, no lone surrogate, at most MAX_TASK_CHARS code points. */
export function parseTask(value: unknown): string | null {
  return parseText(value, MAX_TASK_CHARS);
}

/*
 * Matches a UTC moment written YYYY-MM-DDTHH:MM, with optional seconds and up to three decimals, ending in Z. Only UTC
 * is taken, so no offset or local time is ever guessed. Captures year, month, day, hour, minute, second, fraction.
 */
const UTC_MOMENT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?Z$/;

/* Matches a time of day HH:MM on the 24-hour clock, 00:00 to 23:59, both parts two digits. Captures hour and minute. */
const TIME_OF_DAY = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** The moment in ms, or null for text that is not a real UTC moment (a 30 February is not one). */
export function parseUtcMoment(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = UTC_MOMENT.exec(value);
  if (match === null) return null;
  // Seconds left out are 0. Every part is digits, so Number never fails here.
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0] = match
    .slice(1, 7)
    .map((part: string | undefined) => Number(part ?? "0"));
  // A fraction of "5" is 500 ms and "05" is 50 ms, so it is padded to three digits before it is read.
  const ms = Number((match[7] ?? "").padEnd(3, "0"));
  const moment = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const date = new Date(moment);
  // Date.UTC rolls an impossible date into the next month and reads years 0-99 as 1900-1999; reading the parts back
  // catches both.
  const same =
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second;
  return same ? moment : null;
}

export function isTimeOfDay(value: unknown): value is string {
  return typeof value === "string" && TIME_OF_DAY.test(value);
}

/** The SDK cron for a daily time: minute and hour as plain numbers, every day. */
export function cronFor(time: string): string {
  const match = TIME_OF_DAY.exec(time);
  if (match === null) throw new RangeError("not a time of day");
  return `${Number(match[2])} ${Number(match[1])} * * *`;
}

/**
 * A schedule as the owner sent it: `task` and `when`, where `when` is {"kind":"once","at":<UTC moment>} or
 * {"kind":"daily","time":"HH:MM"}. `now` is the body's clock, the one that fires it.
 */
export function parseSchedule(task: unknown, when: unknown, now: number): ParsedSchedule {
  const text = parseTask(task);
  if (text === null) return { ok: false, reason: "task_invalid" };
  if (typeof when !== "object" || when === null || Array.isArray(when)) return { ok: false, reason: "when_invalid" };
  const kind = own(when, "kind");
  if (kind === "daily") {
    const time = own(when, "time");
    if (!isTimeOfDay(time) || Object.keys(when).length !== 2) return { ok: false, reason: "when_invalid" };
    return { ok: true, task: text, when: { kind: "daily", time }, atMs: null };
  }
  if (kind !== "once" || Object.keys(when).length !== 2) return { ok: false, reason: "when_invalid" };
  const atMs = parseUtcMoment(own(when, "at"));
  if (atMs === null) return { ok: false, reason: "when_invalid" };
  if (atMs - now < MIN_LEAD_MS) return { ok: false, reason: "at_too_soon" };
  if (atMs - now > MAX_LEAD_MS) return { ok: false, reason: "at_too_far" };
  return { ok: true, task: text, when: { kind: "once", at: new Date(atMs).toISOString() }, atMs };
}

function own(body: object, key: string): unknown {
  return Object.hasOwn(body, key) ? Reflect.get(body, key) : undefined;
}

// ---- The event a due schedule sends to the API ----

/** POST /internal/agents/events, served by services/api/api/agent_events.py. The README has the contract. */
export interface ScheduleEvent {
  readonly user_id: string;
  readonly name: string;
  readonly kind: "schedule";
  readonly schedule_id: string;
  readonly task: string;
  /** The moment the schedule was due, the same on its retry: the API runs one (schedule_id, fired_at) once. */
  readonly fired_at: string;
}

export type Delivery =
  /** The API took it. `duplicate`: it had taken this very fire before, and runs it once. */
  | { readonly ok: true; readonly duplicate: boolean }
  /**
   * The API did not take it. `refused`: it answered that the owner is below a verified owner. `retryable`: no answer,
   * or one that can change on its own (a 5xx, 429, 403), so one more try can work.
   */
  | { readonly ok: false; readonly refused: boolean; readonly retryable: boolean; readonly reason: string; readonly cause?: unknown };

/** Where a due schedule goes. Replaceable on the body so tests stand in for the API. */
export interface ScheduleEvents {
  send(event: ScheduleEvent): Promise<Delivery>;
}

/*
 * The event route's URL. A service binding sends every request to the bound Worker whatever the host says, so the
 * host names nothing on the internet (the same origin as src/level-source.ts uses for the level route).
 */
const EVENTS_URL = "https://api.internal/internal/agents/events";

export interface HttpScheduleEventsOptions {
  readonly api: ApiBinding;
  readonly apiKey: string | undefined;
  readonly timeoutMs?: number;
}

/**
 * Posts the event over the API's service binding with the body's own API key, as the level route is read
 * (src/level-source.ts): no redirect is followed, and the call gives up after DEFAULT_TIMEOUT_MS. Never throws.
 */
export class HttpScheduleEvents implements ScheduleEvents {
  readonly #api: ApiBinding;
  readonly #apiKey: string | undefined;
  readonly #timeoutMs: number;

  constructor(options: HttpScheduleEventsOptions) {
    this.#api = options.api;
    this.#apiKey = options.apiKey;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  send(event: ScheduleEvent): Promise<Delivery> {
    return postEvent({ api: this.#api, apiKey: this.#apiKey, timeoutMs: this.#timeoutMs }, event);
  }
}

/**
 * Posts one event to the API's event route over its service binding with the body's own key. Shared by every kind of
 * event the body sends the brain (schedules here, workflows in src/workflows.ts), so all of them go one path. Never
 * throws.
 */
export async function postEvent(options: Required<HttpScheduleEventsOptions>, event: object): Promise<Delivery> {
  // No key is a deploy without its secret: trying again in a minute cannot add one.
  if (options.apiKey === undefined || options.apiKey.length === 0) {
    return { ok: false, refused: false, retryable: false, reason: "no_api_key" };
  }
  let response: Response;
  try {
    response = await options.api.fetch(EVENTS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(event),
      // A redirect would carry the key to wherever it points; the contract has none, so any 3xx is a failure.
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return { ok: false, refused: false, retryable: true, reason: timedOut ? "timeout" : "network", cause: error };
  }
  await response.body?.cancel();
  return deliveryOf(response.status);
}

/** What an answer from the event route means. The body of the answer is not needed: the status says it all. */
export function deliveryOf(status: number): Delivery {
  if (status === 202) return { ok: true, duplicate: false };
  if (status === 200) return { ok: true, duplicate: true };
  const reason = `status_${status}`;
  // The API reads a registry record it cannot reach as visitor (services/api/agent/power.py, level_of), so its 403
  // can be a database that was down for a few seconds, and one more look can pass.
  if (status === 403) return { ok: false, refused: true, retryable: true, reason };
  // The API's own trouble, or too much at once: it can pass. Anything else (a redirect, 400, 401) will not.
  const retryable = status >= 500 || status === 429;
  return { ok: false, refused: false, retryable, reason };
}
