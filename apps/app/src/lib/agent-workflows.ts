/**
 * The owner's workflows: jobs the agent learned in a chat and runs again on a trigger (services/api, the owner routes
 * under /api/agent/workflows, which pass the agent body's own workflow object through). The API finds the owner's
 * agent from the sign-in, so nothing here names an agent.
 *
 * The body keeps a workflow's schedule as a time of day in a named time zone (the owner's, when it was saved) and
 * works out `next_run_at` itself; this page only puts those into words, and shows every moment in the viewer's zone.
 */
import { ApiError, apiDelete, apiGet, apiGetBlob, apiPost } from "./api";

export type WorkflowStatus = "draft" | "testing" | "live" | "paused" | "failed_test";

export type WorkflowTrigger =
  | { kind: "manual" }
  /** `days` are ISO weekdays, 1 (Monday) to 7 (Sunday); `time` is HH:MM, 24-hour, in `zone`. */
  | { kind: "schedule"; time: string; days: number[]; zone: string }
  | { kind: "mail"; from: string[] }
  | { kind: "webhook" };

export interface HeldSend {
  tool: string;
  summary: string;
}

export interface WorkflowTest {
  run_id: string;
  at: number;
  outcome: "passed" | "failed" | "running";
  conversation_id: string;
  held: HeldSend[];
  summary: string;
}

export type RunTrigger = "schedule" | "mail" | "webhook" | "manual" | "test";

export interface WorkflowRun {
  run_id: string;
  at: number;
  trigger: RunTrigger;
  conversation_id: string;
  outcome: "running" | "done" | "failed" | "skipped";
  summary: string;
}

export interface WorkflowVersion {
  version: number;
  name: string;
  steps: string[];
  trigger: WorkflowTrigger;
  saved_at: number;
}

export interface Workflow {
  id: string;
  name: string;
  steps: string[];
  trigger: WorkflowTrigger;
  status: WorkflowStatus;
  version: number;
  versions: WorkflowVersion[];
  /** The private link that starts it. Only for a web-link trigger, and only ever shown to the owner. */
  webhook_url: string | null;
  last_test: WorkflowTest | null;
  runs: WorkflowRun[];
  next_run_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface WorkflowList {
  workflows: Workflow[];
  limit: number;
}

// ── Reading the API's answer ────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isMoment(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function textOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function texts(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return allowed.find((item) => item === value) ?? null;
}

const STATUSES: readonly WorkflowStatus[] = ["draft", "testing", "live", "paused", "failed_test"];
const RUN_TRIGGERS: readonly RunTrigger[] = ["schedule", "mail", "webhook", "manual", "test"];
const RUN_OUTCOMES: readonly WorkflowRun["outcome"][] = ["running", "done", "failed", "skipped"];
const TEST_OUTCOMES: readonly WorkflowTest["outcome"][] = ["passed", "failed", "running"];

export function readTrigger(value: unknown): WorkflowTrigger | null {
  if (!isRecord(value)) return null;
  switch (value.kind) {
    case "manual":
      return { kind: "manual" };
    case "webhook":
      return { kind: "webhook" };
    case "mail":
      return { kind: "mail", from: texts(value.from) };
    case "schedule": {
      const days = Array.isArray(value.days) ? value.days.filter((day): day is number => Number.isInteger(day) && day >= 1 && day <= 7) : [];
      if (typeof value.time !== "string" || typeof value.zone !== "string") return null;
      return { kind: "schedule", time: value.time, days, zone: value.zone };
    }
    default:
      return null;
  }
}

function readHeld(value: unknown): HeldSend | null {
  if (!isRecord(value) || typeof value.tool !== "string") return null;
  return { tool: value.tool, summary: textOr(value.summary, "") };
}

function readTest(value: unknown): WorkflowTest | null {
  if (!isRecord(value) || !isMoment(value.at)) return null;
  const outcome = oneOf(value.outcome, TEST_OUTCOMES);
  if (outcome === null) return null;
  const held = Array.isArray(value.held) ? value.held.map(readHeld).filter((item): item is HeldSend => item !== null) : [];
  return {
    run_id: textOr(value.run_id, ""),
    at: value.at,
    outcome,
    conversation_id: textOr(value.conversation_id, ""),
    held,
    summary: textOr(value.summary, ""),
  };
}

function readRun(value: unknown): WorkflowRun | null {
  if (!isRecord(value) || !isMoment(value.at)) return null;
  const trigger = oneOf(value.trigger, RUN_TRIGGERS);
  const outcome = oneOf(value.outcome, RUN_OUTCOMES);
  if (trigger === null || outcome === null) return null;
  return {
    run_id: textOr(value.run_id, ""),
    at: value.at,
    trigger,
    conversation_id: textOr(value.conversation_id, ""),
    outcome,
    summary: textOr(value.summary, ""),
  };
}

function readVersion(value: unknown): WorkflowVersion | null {
  if (!isRecord(value) || !Number.isInteger(value.version) || !isMoment(value.saved_at)) return null;
  const trigger = readTrigger(value.trigger);
  if (trigger === null) return null;
  return { version: Number(value.version), name: textOr(value.name, ""), steps: texts(value.steps), trigger, saved_at: value.saved_at };
}

function listOf<T>(value: unknown, read: (item: unknown) => T | null): T[] {
  return Array.isArray(value) ? value.map(read).filter((item): item is T => item !== null) : [];
}

/** One workflow from the API, checked. Null when it lacks what a row needs: an id, a name, a status and a trigger. */
export function readWorkflow(value: unknown): Workflow | null {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.name !== "string") return null;
  const status = oneOf(value.status, STATUSES);
  const trigger = readTrigger(value.trigger);
  if (status === null || trigger === null) return null;
  return {
    id: value.id,
    name: value.name,
    steps: texts(value.steps),
    trigger,
    status,
    version: Number.isInteger(value.version) ? Number(value.version) : 1,
    versions: listOf(value.versions, readVersion),
    webhook_url: typeof value.webhook_url === "string" && value.webhook_url !== "" ? value.webhook_url : null,
    last_test: readTest(value.last_test),
    runs: listOf(value.runs, readRun),
    next_run_at: isMoment(value.next_run_at) ? value.next_run_at : null,
    created_at: isMoment(value.created_at) ? value.created_at : 0,
    updated_at: isMoment(value.updated_at) ? value.updated_at : 0,
  };
}

/** The list from the API, checked. A workflow that cannot be read is left out and counted in `dropped`. */
export function readWorkflowList(body: unknown): { list: WorkflowList; dropped: number } {
  if (!isRecord(body) || !Array.isArray(body.workflows)) {
    throw new Error("Your agent's workflows came back in a shape this page does not know.");
  }
  const workflows = listOf(body.workflows, readWorkflow);
  const limit = Number.isInteger(body.limit) ? Number(body.limit) : workflows.length;
  return { list: { workflows, limit }, dropped: body.workflows.length - workflows.length };
}

// ── Calls ───────────────────────────────────────────────────────────

/** Null when this API has no workflows yet (its routes answer 404). */
export async function getWorkflows(): Promise<WorkflowList | null> {
  let body: unknown;
  try {
    body = await apiGet<unknown>("/api/agent/workflows", { noCache: true });
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 404) return null;
    throw cause;
  }
  const { list, dropped } = readWorkflowList(body);
  if (dropped > 0) console.warn(`${dropped} of your agent's workflows could not be read and were left out`);
  return list;
}

function path(id: string, action?: string): string {
  const base = `/api/agent/workflows/${encodeURIComponent(id)}`;
  return action === undefined ? base : `${base}/${action}`;
}

export function testWorkflow(id: string): Promise<unknown> {
  return apiPost<unknown>(path(id, "test"), {});
}

export function runWorkflow(id: string): Promise<unknown> {
  return apiPost<unknown>(path(id, "run"), {});
}

export function pauseWorkflow(id: string): Promise<unknown> {
  return apiPost<unknown>(path(id, "pause"), {});
}

export function resumeWorkflow(id: string): Promise<unknown> {
  return apiPost<unknown>(path(id, "resume"), {});
}

export function deleteWorkflow(id: string): Promise<unknown> {
  return apiDelete<unknown>(path(id));
}

/**
 * The picture of the page the agent's browser is on, as an image file. Null when there is none (404): the browser
 * has opened nothing, or the API has no pictures yet.
 */
export async function getBrowserShot(signal: AbortSignal): Promise<Blob | null> {
  try {
    return await apiGetBlob("/api/agent/browser/screenshot", signal);
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 404) return null;
    throw cause;
  }
}

// ── Words ───────────────────────────────────────────────────────────

export const STATUS_WORDS: Readonly<Record<WorkflowStatus, { words: string; pill: string }>> = {
  draft: { words: "Draft", pill: "pd-pill" },
  testing: { words: "Testing…", pill: "pd-pill pd-pill--wait" },
  live: { words: "Live", pill: "pd-pill pd-pill--ok" },
  paused: { words: "Paused", pill: "pd-pill" },
  failed_test: { words: "Test failed", pill: "pd-pill pd-pill--stop" },
};

const SHORT_DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const LONG_DAYS = ["Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays", "Sundays"];
const WEEKDAYS = "1,2,3,4,5";
const WEEKEND = "6,7";
const EVERY_DAY = "1,2,3,4,5,6,7";

/** Which days, in words: "Weekdays", "Every day", "Mondays", "Mon, Wed and Fri". */
export function daysWords(days: readonly number[]): string {
  const sorted = [...new Set(days)].filter((day) => day >= 1 && day <= 7).sort((a, b) => a - b);
  const key = sorted.join(",");
  if (key === EVERY_DAY || key === "") return "Every day";
  if (key === WEEKDAYS) return "Weekdays";
  if (key === WEEKEND) return "Weekends";
  if (sorted.length === 1) return LONG_DAYS[sorted[0] - 1];
  const names = sorted.map((day) => SHORT_DAYS[day - 1]);
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/* Matches a time of day as the body keeps it, HH:MM, capturing hour and minute. */
const TIME_OF_DAY = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** A time of day as the viewer's locale writes one ("9:00 AM"), whatever zone it is in. */
function clockWords(time: string, locale: string | undefined): string {
  const match = TIME_OF_DAY.exec(time);
  if (match === null) return time;
  // Any day will do: the time of day is written in UTC, so no zone moves it.
  const moment = Date.UTC(2026, 0, 5, Number(match[1]), Number(match[2]));
  return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", timeZone: "UTC" }).format(moment);
}

/** A time zone's short name on a day ("IST", "CET", "GMT+5:30" where the locale has no name for it). */
export function zoneWords(zone: string, on: number, locale?: string): string {
  try {
    const parts = new Intl.DateTimeFormat(locale, { timeZone: zone, timeZoneName: "short" }).formatToParts(on);
    return parts.find((part) => part.type === "timeZoneName")?.value ?? zone;
  } catch (cause) {
    // A zone this browser does not know: its IANA name is still the truth.
    console.debug(`The time zone ${zone} is not known to this browser`, cause);
    return zone;
  }
}

function sendersWords(from: readonly string[]): string {
  if (from.length === 0) return "When mail comes from a listed sender";
  if (from.length === 1) return `When mail comes from ${from[0]}`;
  if (from.length === 2) return `When mail comes from ${from[0]} or ${from[1]}`;
  return `When mail comes from ${from[0]} or ${from.length - 1} other senders`;
}

/**
 * What starts a workflow, as one plain sentence: "Weekdays at 9:00 AM IST", "When mail comes from boss@example.com",
 * "When the private link is called", "By hand". A schedule names its own zone, which is the owner's and may not be
 * the viewer's. `on` picks the day the zone's name is read for (summer time changes it); `locale` is for tests.
 */
export function triggerWords(trigger: WorkflowTrigger, on: number = Date.now(), locale?: string): string {
  switch (trigger.kind) {
    case "manual":
      return "By hand";
    case "webhook":
      return "When the private link is called";
    case "mail":
      return sendersWords(trigger.from);
    case "schedule":
      return `${daysWords(trigger.days)} at ${clockWords(trigger.time, locale)} ${zoneWords(trigger.zone, on, locale)}`;
  }
}

// The sends a test run holds back, by tool (services/api agent/own_sends.py and the agent's own tools). A Map, not an
// object: the tool is the API's text, and "constructor" is a key of every object.
const HELD_NOUNS: ReadonlyMap<string, string> = new Map([
  ["send_agent_mail", "mail"],
  ["send_gmail_email", "mail from your Gmail"],
  ["post_tweet", "a post on X"],
  ["send_twitter_dm", "a message on X"],
  ["post_to_linkedin", "a post on LinkedIn"],
  ["send_linkedin_dm", "a message on LinkedIn"],
  ["browser_act", "a step on a web page"],
]);

/* Matches a summary that starts with its recipient, "To a@b.c: Daily plan", capturing the recipient and the rest. */
const TO_SUMMARY = /^To ([^:]+):\s*([\s\S]*)$/;

/** A send the test held back, in words: "Held back: mail to a@b.c — Daily plan". */
export function heldWords(held: HeldSend): string {
  const noun = HELD_NOUNS.get(held.tool) ?? "a send";
  const summary = held.summary.trim();
  if (summary === "") return `Held back: ${noun}`;
  const to = TO_SUMMARY.exec(summary);
  if (to !== null) return to[2].trim() === "" ? `Held back: ${noun} to ${to[1].trim()}` : `Held back: ${noun} to ${to[1].trim()} — ${to[2].trim()}`;
  return `Held back: ${noun} — ${summary}`;
}

export type Tone = "plain" | "good" | "warn" | "bad";

export const RUN_OUTCOME_WORDS: Readonly<Record<WorkflowRun["outcome"], { words: string; tone: Tone }>> = {
  running: { words: "Running", tone: "warn" },
  done: { words: "Done", tone: "good" },
  failed: { words: "Failed", tone: "bad" },
  skipped: { words: "Skipped: your agent was off or stopped", tone: "plain" },
};

export const RUN_TRIGGER_WORDS: Readonly<Record<RunTrigger, string>> = {
  schedule: "On its schedule",
  mail: "From a mail",
  webhook: "From the private link",
  manual: "By hand",
  test: "Test run",
};

export const TEST_OUTCOME_WORDS: Readonly<Record<WorkflowTest["outcome"], { words: string; tone: Tone }>> = {
  passed: { words: "Test passed", tone: "good" },
  failed: { words: "Test failed", tone: "bad" },
  running: { words: "Testing now", tone: "warn" },
};

/**
 * The day a workflow's schedule zone is named for: its next run, or else when it was last saved. A moment from the
 * workflow itself, so the words do not change from one render to the next.
 */
export function zoneDay(workflow: Workflow): number {
  return workflow.next_run_at ?? workflow.updated_at;
}

/** What the owner can do with a workflow in its state (the body's own status rules, WORKFLOWS-LIVE-SPEC 1). */
export function workflowActions(status: WorkflowStatus): { test: boolean; run: boolean; pause: boolean; resume: boolean } {
  return { test: status !== "testing", run: status === "live", pause: status === "live", resume: status === "paused" };
}

/** True while something of the workflow is under way, so its page asks again soon for how it ended. */
export function isUnderWay(workflow: Workflow): boolean {
  return workflow.status === "testing" || workflow.last_test?.outcome === "running" || workflow.runs.some((run) => run.outcome === "running");
}

/** Newest first, at most `max`. */
export function latestRuns(runs: readonly WorkflowRun[], max: number): WorkflowRun[] {
  return [...runs].sort((a, b) => b.at - a.at).slice(0, max);
}
