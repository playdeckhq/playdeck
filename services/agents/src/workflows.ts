/**
 * The owner's workflows (shared spec "Workflows and live view", sections 1 and 2): what a workflow may be, when a
 * schedule trigger fires next in the owner's zone, the stored shape, and the event a run sends the brain. The body keeps
 * each workflow (AgentBody, src/body.ts) and fires it; this module holds the rules, so the routes and the body judge
 * every input the same way.
 */

import { parseAddress } from "./mail";
import { DEFAULT_TIMEOUT_MS, type ApiBinding } from "./level-source";
import { isTimeOfDay, parseText, postEvent, type Delivery } from "./schedules";

/** Workflows per agent, counted in the body's own table. */
export const MAX_WORKFLOWS = 20;
export const MAX_NAME_CHARS = 80;
export const MAX_STEPS = 20;
export const MAX_STEP_CHARS = 500;
export const MAX_MAIL_SENDERS = 10;
export const VERSIONS_KEPT = 10;
export const RUNS_KEPT = 20;
/*
 * Runs started by the outside world (the private web link, mail from a listed sender) per workflow per UTC day. Every
 * run is a whole turn of the brain on the owner's model budget, and anyone holding the link or able to send mail as a
 * listed sender can start one, so the count is held where nobody but the owner can raise it.
 */
export const MAX_OUTSIDE_RUNS_PER_DAY = 30;
/* The webhook door reads at most this many bytes of a request body; the spec's 8 KB. */
export const MAX_WEBHOOK_BYTES = 8 * 1024;
export const MAX_WEBHOOK_INPUT_CHARS = 8000;
export const MAX_MAIL_INPUT_CHARS = 4000;
export const MAX_SUMMARY_CHARS = 2000;
export const MAX_HELD = 50;
export const MAX_HELD_TOOL_CHARS = 80;
export const MAX_HELD_SUMMARY_CHARS = 300;
export const MAX_CONVERSATION_ID_CHARS = 200;
/*
 * A test with no report after this long is taken as lost (the API restarted mid-turn), so the owner can start another
 * instead of a workflow stuck in `testing` for good. A brain turn ends well inside it.
 */
export const TEST_STALE_MS = 30 * 60_000;
/* An IANA zone name is at most a few dozen characters ("America/Argentina/ComodRivadavia" is 32). */
const MAX_ZONE_CHARS = 64;

export type WorkflowTrigger =
  | { readonly kind: "manual" }
  /** `time` HH:MM on the 24-hour clock in `zone`; `days` ISO weekdays 1 (Mon) to 7 (Sun), sorted, unique. */
  | { readonly kind: "schedule"; readonly time: string; readonly days: readonly number[]; readonly zone: string }
  /** Lower-cased plain addresses, unique. */
  | { readonly kind: "mail"; readonly from: readonly string[] }
  | { readonly kind: "webhook" };

export const WORKFLOW_STATUSES = ["draft", "testing", "live", "paused", "failed_test"] as const;
export type WorkflowStatus = (typeof WORKFLOW_STATUSES)[number];

export const RUN_TRIGGERS = ["schedule", "mail", "webhook", "manual", "test"] as const;
export type RunTrigger = (typeof RUN_TRIGGERS)[number];

export const RUN_OUTCOMES = ["running", "done", "failed", "skipped"] as const;
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

export const TEST_OUTCOMES = ["running", "passed", "failed"] as const;
export type TestOutcome = (typeof TEST_OUTCOMES)[number];

export interface HeldSend {
  readonly tool: string;
  readonly summary: string;
}

export interface WorkflowVersion {
  readonly version: number;
  readonly name: string;
  readonly steps: readonly string[];
  readonly trigger: WorkflowTrigger;
  readonly savedAt: number;
}

export interface LastTest {
  readonly runId: string;
  readonly at: number;
  readonly outcome: TestOutcome;
  readonly conversationId: string | null;
  readonly held: readonly HeldSend[];
  readonly summary: string;
}

export interface WorkflowRun {
  readonly runId: string;
  readonly at: number;
  readonly trigger: RunTrigger;
  readonly conversationId: string | null;
  readonly outcome: RunOutcome;
  readonly summary: string;
}

/** One workflow as the body keeps it. `versions` and `runs` are oldest first. */
export interface Workflow {
  readonly id: string;
  readonly name: string;
  readonly steps: readonly string[];
  readonly trigger: WorkflowTrigger;
  readonly status: WorkflowStatus;
  readonly version: number;
  readonly versions: readonly WorkflowVersion[];
  /** The private link's secret part; only a webhook trigger has one. Shown to the owner only, never logged. */
  readonly hookId: string | null;
  readonly lastTest: LastTest | null;
  readonly runs: readonly WorkflowRun[];
  readonly nextRunAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** The UTC day `outsideRuns` counts, and how many outside runs it had. */
  readonly outsideDay: string;
  readonly outsideRuns: number;
}

export type WorkflowInputProblem = "name_invalid" | "steps_invalid" | "trigger_invalid" | "zone_invalid";

export type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: WorkflowInputProblem };

// ---- Input ----

export function parseName(value: unknown): string | null {
  return parseText(value, MAX_NAME_CHARS);
}

export function parseSteps(value: unknown): readonly string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_STEPS) return null;
  const steps: string[] = [];
  for (const item of value) {
    const step = parseText(item, MAX_STEP_CHARS);
    if (step === null) return null;
    steps.push(step);
  }
  return steps;
}

/**
 * The zone as sent when Intl knows it, else null. Only its case is fixed ("america/new_york" becomes
 * "America/New_York"): Intl's own name can be an older alias (ICU resolves "Asia/Kolkata" to "Asia/Calcutta"), and the
 * owner's app should get back the zone it chose.
 */
export function canonicalZone(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_ZONE_CHARS) return null;
  try {
    const resolved = new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone;
    return resolved.toLowerCase() === value.toLowerCase() ? resolved : value;
  } catch (error) {
    // Intl refuses a zone it does not know with a RangeError; anything else is not about the input.
    if (error instanceof RangeError) return null;
    throw error;
  }
}

function own(body: object, key: string): unknown {
  return Object.hasOwn(body, key) ? Reflect.get(body, key) : undefined;
}

/**
 * A trigger as the owner (through the brain) sent it. Fields other kinds use are ignored, so a model that adds one does
 * not fail the save; only the known fields are kept. Days are kept sorted and unique, addresses lower-cased and unique.
 */
export function parseTrigger(value: unknown): Parsed<WorkflowTrigger> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false, reason: "trigger_invalid" };
  switch (own(value, "kind")) {
    case "manual":
      return { ok: true, value: { kind: "manual" } };
    case "webhook":
      return { ok: true, value: { kind: "webhook" } };
    case "mail":
      return parseMailTrigger(own(value, "from"));
    case "schedule":
      return parseScheduleTrigger(own(value, "time"), own(value, "days"), own(value, "zone"));
    default:
      return { ok: false, reason: "trigger_invalid" };
  }
}

function parseMailTrigger(from: unknown): Parsed<WorkflowTrigger> {
  if (!Array.isArray(from) || from.length < 1 || from.length > MAX_MAIL_SENDERS) return { ok: false, reason: "trigger_invalid" };
  const addresses = new Set<string>();
  for (const item of from) {
    const address = parseAddress(item);
    if (address === null) return { ok: false, reason: "trigger_invalid" };
    addresses.add(address);
  }
  return { ok: true, value: { kind: "mail", from: [...addresses] } };
}

function parseScheduleTrigger(time: unknown, days: unknown, zone: unknown): Parsed<WorkflowTrigger> {
  if (!isTimeOfDay(time) || !Array.isArray(days) || days.length < 1 || days.length > 7) return { ok: false, reason: "trigger_invalid" };
  const unique = new Set<number>();
  for (const day of days) {
    if (typeof day !== "number" || !Number.isInteger(day) || day < 1 || day > 7) return { ok: false, reason: "trigger_invalid" };
    unique.add(day);
  }
  const canonical = canonicalZone(zone);
  if (canonical === null) return { ok: false, reason: "zone_invalid" };
  return { ok: true, value: { kind: "schedule", time, days: [...unique].sort((a, b) => a - b), zone: canonical } };
}

export interface WorkflowSpec {
  readonly name: string;
  readonly steps: readonly string[];
  readonly trigger: WorkflowTrigger;
}

/** A whole new workflow: every field must be there. */
export function parseWorkflow(name: unknown, steps: unknown, trigger: unknown): Parsed<WorkflowSpec> {
  const parsedName = parseName(name);
  if (parsedName === null) return { ok: false, reason: "name_invalid" };
  const parsedSteps = parseSteps(steps);
  if (parsedSteps === null) return { ok: false, reason: "steps_invalid" };
  const parsedTrigger = parseTrigger(trigger);
  if (!parsedTrigger.ok) return parsedTrigger;
  return { ok: true, value: { name: parsedName, steps: parsedSteps, trigger: parsedTrigger.value } };
}

export type WorkflowChanges = Partial<WorkflowSpec>;

/** An update: each field may be left out (undefined), and a field that is there is judged as on a create. */
export function parseChanges(name: unknown, steps: unknown, trigger: unknown): Parsed<WorkflowChanges> {
  const changes: { name?: string; steps?: readonly string[]; trigger?: WorkflowTrigger } = {};
  if (name !== undefined) {
    const parsed = parseName(name);
    if (parsed === null) return { ok: false, reason: "name_invalid" };
    changes.name = parsed;
  }
  if (steps !== undefined) {
    const parsed = parseSteps(steps);
    if (parsed === null) return { ok: false, reason: "steps_invalid" };
    changes.steps = parsed;
  }
  if (trigger !== undefined) {
    const parsed = parseTrigger(trigger);
    if (!parsed.ok) return parsed;
    changes.trigger = parsed.value;
  }
  return { ok: true, value: changes };
}

export function sameTrigger(a: WorkflowTrigger, b: WorkflowTrigger): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function sameSteps(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((step, index) => step === b[index]);
}

/** True when the changes leave name, steps and trigger as they are. */
export function changesNothing(workflow: Workflow, changes: WorkflowChanges): boolean {
  return (
    (changes.name === undefined || changes.name === workflow.name) &&
    (changes.steps === undefined || sameSteps(changes.steps, workflow.steps)) &&
    (changes.trigger === undefined || sameTrigger(changes.trigger, workflow.trigger))
  );
}

// ---- Ids ----

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function newWorkflowId(): string {
  return `wf_${randomHex(8)}`;
}

export function newRunId(): string {
  return `run_${randomHex(8)}`;
}

/** 32 random bytes as base64url without padding: 43 characters. */
export function newHookId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/* Matches a workflow id as newWorkflowId writes it. */
export const WORKFLOW_ID_PATTERN = /^wf_[0-9a-f]{16}$/;
/* Matches a run id as newRunId writes it. */
export const RUN_ID_PATTERN = /^run_[0-9a-f]{16}$/;
/* Matches a hook id as newHookId writes it: 43 base64url characters. */
export const HOOK_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const encoder = new TextEncoder();

/**
 * True when `presented` is `stored`, compared in constant time on SHA-256 digests (equal lengths, as timingSafeEqual
 * needs), so the door's timing says nothing about how much of a guessed hook id was right.
 */
export async function sameHookId(presented: string, stored: string): Promise<boolean> {
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(presented)),
    crypto.subtle.digest("SHA-256", encoder.encode(stored)),
  ]);
  return crypto.subtle.timingSafeEqual(left, right);
}

// ---- When a schedule trigger fires next ----

interface LocalParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function formatterFor(zone: string): Intl.DateTimeFormat {
  const known = FORMATTERS.get(zone);
  if (known !== undefined) return known;
  const made = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  });
  FORMATTERS.set(zone, made);
  return made;
}

/** The wall-clock date and time in `zone` at the moment `ms`. */
function localParts(ms: number, zone: string): LocalParts {
  const parts = new Map<string, number>();
  for (const part of formatterFor(zone).formatToParts(new Date(ms))) {
    if (part.type !== "literal") parts.set(part.type, Number(part.value));
  }
  const read = (key: string): number => {
    const value = parts.get(key);
    if (value === undefined || !Number.isFinite(value)) throw new Error(`Intl gave no ${key} for a zoned moment`);
    return value;
  };
  // Some engines write midnight as hour 24 even with h23; it is hour 0 of the same day there.
  const hour = read("hour") % 24;
  return { year: read("year"), month: read("month"), day: read("day"), hour, minute: read("minute"), second: read("second") };
}

/** How far `zone` is ahead of UTC at the moment `ms`, in ms. */
function offsetAt(ms: number, zone: string): number {
  const whole = Math.floor(ms / 1000) * 1000;
  const local = localParts(whole, zone);
  return Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second) - whole;
}

/**
 * The moment the wall clock in `zone` reads `hour:minute` on the given date. Two passes find the offset in force at
 * that moment, not at the guess. A time the clocks skip (spring forward) runs at the first moment after the gap, the
 * time the owner would see on the clock had it not jumped; a time that happens twice (fall back) runs at the first.
 */
function zonedMoment(year: number, month: number, day: number, hour: number, minute: number, zone: string): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const first = guess - offsetAt(guess, zone);
  const second = guess - offsetAt(first, zone);
  const local = localParts(second, zone);
  if (local.hour === hour && local.minute === minute) return second;
  return Math.max(first, second);
}

/** ISO weekday, 1 (Mon) to 7 (Sun), of a calendar date. */
function isoWeekday(year: number, month: number, day: number): number {
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return weekday === 0 ? 7 : weekday;
}

/* Today and the next eight days in the zone: every weekday comes up within seven, and one more covers a skipped day. */
const SEARCH_DAYS = 9;

/** The first moment after `after` that the trigger fires, or null when none is found (no valid days). */
export function nextScheduleRun(trigger: Extract<WorkflowTrigger, { kind: "schedule" }>, after: number): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(trigger.time);
  if (match === null) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const today = localParts(after, trigger.zone);
  for (let offset = 0; offset < SEARCH_DAYS; offset += 1) {
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + offset));
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    if (!trigger.days.includes(isoWeekday(year, month, day))) continue;
    const moment = zonedMoment(year, month, day, hour, minute, trigger.zone);
    if (moment > after) return moment;
  }
  return null;
}

// ---- Changes to a workflow, as pure steps the body applies inside its transactions ----

function trimRuns(runs: readonly WorkflowRun[]): readonly WorkflowRun[] {
  return runs.slice(-RUNS_KEPT);
}

export function withRun(workflow: Workflow, run: WorkflowRun): Workflow {
  return { ...workflow, runs: trimRuns([...workflow.runs, run]) };
}

/** The workflow with one run's outcome and summary replaced; unchanged when the run is no longer kept. */
export function withRunOutcome(
  workflow: Workflow,
  runId: string,
  outcome: RunOutcome,
  summary: string,
  conversationId: string | null,
): Workflow {
  const runs = workflow.runs.map((run) =>
    run.runId === runId ? { ...run, outcome, summary, conversationId: conversationId ?? run.conversationId } : run,
  );
  return { ...workflow, runs };
}

/** A new version from the changes: the one before goes to `versions` (last VERSIONS_KEPT), status back to draft. */
export function withChanges(workflow: Workflow, changes: WorkflowChanges, now: number): Workflow {
  const trigger = changes.trigger ?? workflow.trigger;
  const previous: WorkflowVersion = {
    version: workflow.version,
    name: workflow.name,
    steps: workflow.steps,
    trigger: workflow.trigger,
    savedAt: workflow.updatedAt,
  };
  let hookId: string | null = null;
  if (trigger.kind === "webhook") hookId = workflow.hookId ?? newHookId();
  return {
    ...workflow,
    name: changes.name ?? workflow.name,
    steps: changes.steps ?? workflow.steps,
    trigger,
    hookId,
    status: "draft",
    version: workflow.version + 1,
    versions: [...workflow.versions, previous].slice(-VERSIONS_KEPT),
    nextRunAt: null,
    updatedAt: now,
  };
}

/** The workflow with a test just started: `testing`, its last test running, and the run listed. */
export function withTestStarted(workflow: Workflow, runId: string, now: number): Workflow {
  const lastTest: LastTest = { runId, at: now, outcome: "running", conversationId: null, held: [], summary: "" };
  const started = { ...workflow, status: "testing" as const, lastTest, nextRunAt: null };
  return withRun(started, { runId, at: now, trigger: "test", conversationId: null, outcome: "running", summary: "" });
}

/** Whether a test may start now: from any status but `testing`, unless that test is lost (TEST_STALE_MS). */
export function mayStartTest(workflow: Workflow, now: number): boolean {
  if (workflow.status !== "testing") return true;
  return workflow.lastTest === null || now - workflow.lastTest.at > TEST_STALE_MS;
}

export interface RunReport {
  readonly outcome: "done" | "failed" | "passed";
  readonly summary: string;
  readonly held: readonly HeldSend[];
  readonly conversationId: string | null;
}

/**
 * The workflow after the brain reported on one of its runs. The current test's report moves the status: passed makes
 * it live, failed makes it failed_test, and only while it is still `testing` (a pause or an update since wins). A
 * report on an older test or a real run only records the run. Null when the run is not one of this workflow's.
 */
export function withReport(workflow: Workflow, runId: string, report: RunReport): Workflow | null {
  const run = workflow.runs.find((each) => each.runId === runId);
  const isCurrentTest = workflow.lastTest !== null && workflow.lastTest.runId === runId;
  if (run === undefined && !isCurrentTest) return null;
  const passed = report.outcome !== "failed";
  const runOutcome: RunOutcome = passed ? "done" : "failed";
  let next = withRunOutcome(workflow, runId, runOutcome, report.summary, report.conversationId);
  if (isCurrentTest && next.lastTest !== null) {
    const lastTest: LastTest = {
      ...next.lastTest,
      outcome: passed ? "passed" : "failed",
      summary: report.summary,
      held: report.held,
      conversationId: report.conversationId ?? next.lastTest.conversationId,
    };
    next = { ...next, lastTest };
    if (next.status === "testing") next = { ...next, status: passed ? "live" : "failed_test" };
  }
  return next;
}

/** The workflow after its test could not reach the brain: the test failed, and so did the status. */
export function withTestUndelivered(workflow: Workflow, runId: string, summary: string): Workflow {
  let next = withRunOutcome(workflow, runId, "failed", summary, null);
  if (next.lastTest !== null && next.lastTest.runId === runId) {
    next = { ...next, lastTest: { ...next.lastTest, outcome: "failed", summary } };
    if (next.status === "testing") next = { ...next, status: "failed_test" };
  }
  return next;
}

/**
 * Counts one outside run against today's MAX_OUTSIDE_RUNS_PER_DAY. Null when today's are used up; otherwise the
 * workflow with the count raised.
 */
export function withOutsideRunCounted(workflow: Workflow, day: string): Workflow | null {
  const used = workflow.outsideDay === day ? workflow.outsideRuns : 0;
  if (used >= MAX_OUTSIDE_RUNS_PER_DAY) return null;
  return { ...workflow, outsideDay: day, outsideRuns: used + 1 };
}

// ---- Stored form ----

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function wholeNumber(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error(`stored workflow has no ${what}`);
  return value;
}

function textOf(value: unknown, what: string): string {
  if (typeof value !== "string") throw new Error(`stored workflow has no ${what}`);
  return value;
}

function objectOf(value: unknown, what: string): object {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`stored workflow has no ${what}`);
  return value;
}

function arrayOf(value: unknown, what: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new Error(`stored workflow has no ${what}`);
  return value;
}

function storedTrigger(value: unknown): WorkflowTrigger {
  const parsed = parseTrigger(value);
  if (!parsed.ok) throw new Error("stored workflow has an unreadable trigger");
  return parsed.value;
}

function storedSteps(value: unknown): readonly string[] {
  return arrayOf(value, "steps").map((step) => textOf(step, "step"));
}

function storedHeld(value: unknown): HeldSend {
  const held = objectOf(value, "held send");
  return { tool: textOf(own(held, "tool"), "held tool"), summary: textOf(own(held, "summary"), "held summary") };
}

function storedVersion(value: unknown): WorkflowVersion {
  const version = objectOf(value, "version");
  return {
    version: wholeNumber(own(version, "version"), "version number"),
    name: textOf(own(version, "name"), "version name"),
    steps: storedSteps(own(version, "steps")),
    trigger: storedTrigger(own(version, "trigger")),
    savedAt: wholeNumber(own(version, "savedAt"), "version time"),
  };
}

function storedLastTest(value: unknown): LastTest | null {
  if (value === null) return null;
  const test = objectOf(value, "last test");
  const outcome = own(test, "outcome");
  if (!isOneOf(TEST_OUTCOMES, outcome)) throw new Error("stored workflow has an unknown test outcome");
  return {
    runId: textOf(own(test, "runId"), "test run id"),
    at: wholeNumber(own(test, "at"), "test time"),
    outcome,
    conversationId: stringOrNull(own(test, "conversationId")),
    held: arrayOf(own(test, "held"), "held sends").map(storedHeld),
    summary: textOf(own(test, "summary"), "test summary"),
  };
}

function storedRun(value: unknown): WorkflowRun {
  const run = objectOf(value, "run");
  const trigger = own(run, "trigger");
  const outcome = own(run, "outcome");
  if (!isOneOf(RUN_TRIGGERS, trigger) || !isOneOf(RUN_OUTCOMES, outcome)) throw new Error("stored workflow has an unknown run");
  return {
    runId: textOf(own(run, "runId"), "run id"),
    at: wholeNumber(own(run, "at"), "run time"),
    trigger,
    conversationId: stringOrNull(own(run, "conversationId")),
    outcome,
    summary: textOf(own(run, "summary"), "run summary"),
  };
}

/** A workflow from its stored JSON. Throws on a shape this code never writes. */
export function readStoredWorkflow(text: string): Workflow {
  const parsed: unknown = JSON.parse(text);
  const doc = objectOf(parsed, "document");
  const status = own(doc, "status");
  if (!isOneOf(WORKFLOW_STATUSES, status)) throw new Error("stored workflow has an unknown status");
  const nextRunAt = own(doc, "nextRunAt");
  return {
    id: textOf(own(doc, "id"), "id"),
    name: textOf(own(doc, "name"), "name"),
    steps: storedSteps(own(doc, "steps")),
    trigger: storedTrigger(own(doc, "trigger")),
    status,
    version: wholeNumber(own(doc, "version"), "version"),
    versions: arrayOf(own(doc, "versions"), "versions").map(storedVersion),
    hookId: stringOrNull(own(doc, "hookId")),
    lastTest: storedLastTest(own(doc, "lastTest") ?? null),
    runs: arrayOf(own(doc, "runs"), "runs").map(storedRun),
    nextRunAt: nextRunAt === null ? null : wholeNumber(nextRunAt, "next run"),
    createdAt: wholeNumber(own(doc, "createdAt"), "created time"),
    updatedAt: wholeNumber(own(doc, "updatedAt"), "updated time"),
    outsideDay: textOf(own(doc, "outsideDay"), "outside day"),
    outsideRuns: wholeNumber(own(doc, "outsideRuns"), "outside runs"),
  };
}

// ---- The event a run sends the brain ----

export type WorkflowInput =
  | { readonly from: string; readonly subject: string; readonly text: string }
  | { readonly body: string };

/** POST /internal/agents/events, `kind: "workflow"` (spec section 2). Field names are the contract. */
export interface WorkflowEvent {
  readonly kind: "workflow";
  readonly agent: string;
  readonly user_id: string;
  readonly workflow_id: string;
  readonly version: number;
  readonly run_id: string;
  readonly trigger: RunTrigger;
  readonly test: boolean;
  readonly name: string;
  readonly steps: readonly string[];
  readonly input: WorkflowInput | null;
  readonly fired_at: number;
}

export interface WorkflowEvents {
  send(event: WorkflowEvent): Promise<Delivery>;
}

export interface HttpWorkflowEventsOptions {
  readonly api: ApiBinding;
  readonly apiKey: string | undefined;
  readonly timeoutMs?: number;
}

/** Posts the event the same way, to the same route, with the same key, as a schedule's (src/schedules.ts). */
export class HttpWorkflowEvents implements WorkflowEvents {
  readonly #options: Required<HttpWorkflowEventsOptions>;

  constructor(options: HttpWorkflowEventsOptions) {
    this.#options = { api: options.api, apiKey: options.apiKey, timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS };
  }

  send(event: WorkflowEvent): Promise<Delivery> {
    return postEvent(this.#options, event);
  }
}

/** Cuts text to at most `max` UTF-16 units without leaving half a surrogate pair at the end. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}
