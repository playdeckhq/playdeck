import { Agent, type Connection, type Schedule } from "agents";
import { CAP_POWER, DAILY_CAPS, secondsUntilNextUtcDay, utcDay, type CapKind } from "./caps";
import type { AgentComputer, ComputerRefusalCode, ExecResult, SaveTiming, StatusReport, StopReport } from "./computer";
import type { OutputRead } from "./output";
import { markOff } from "./directory";
import type { Env } from "./env";
import { HttpLevelSource, type LevelSource } from "./level-source";
import {
  decide,
  parseLevel,
  type BodySnapshot,
  type GuardResult,
  type Level,
  type LevelReading,
  type LiveLevel,
  type Power,
  type Refusal,
} from "./levels";
import { logError, logInfo, logWarning } from "./log";
import {
  BindingMailSender,
  DELIVERIES,
  DMARC_RESULTS,
  HELD_NOTICES_PER_HOUR,
  HELD_PER_SENDER_PER_HOUR,
  HELD_REASONS,
  HttpMailEvents,
  MAILBOX_KEPT,
  MAIL_STATES,
  MAX_LIST_LIMIT,
  agentAddress,
  replyHeaders,
  type HeldReason,
  type IncomingMail,
  type MailDelivery,
  type MailEvents,
  type MailRecord,
  type MailSender,
  type MailState,
  type SendRequest,
} from "./mail";
import { FILE_EXPORT_TIMEOUT_SEC, MAX_FILE_BYTES, fileExportScript, readFileExport, type FileExport } from "./market";
import { DEFAULT_NETWORK_MODE, decideOutbound, isNetworkMode, normalizeHost, type NetworkMode } from "./network";
import type { InjectedHeader, OutboundAdmission, OutboundSummary } from "./outbound";
import {
  HttpScheduleEvents,
  MAX_SCHEDULES,
  RETRY_DELAY_SECONDS,
  cronFor,
  parseOutcome,
  parseSchedule,
  type Delivery,
  type ScheduleEvents,
  type ScheduleInputProblem,
  type ScheduleOutcome,
  type ScheduleWhen,
} from "./schedules";
import {
  HttpWorkflowEvents,
  MAX_MAIL_INPUT_CHARS,
  MAX_WEBHOOK_INPUT_CHARS,
  MAX_WORKFLOWS,
  changesNothing,
  cutText,
  mayStartTest,
  newHookId,
  newRunId,
  newWorkflowId,
  nextScheduleRun,
  parseChanges,
  parseWorkflow,
  readStoredWorkflow,
  sameHookId,
  withChanges,
  withOutsideRunCounted,
  withReport,
  withRun,
  withRunOutcome,
  withTestStarted,
  withTestUndelivered,
  type RunReport,
  type RunTrigger,
  type Workflow,
  type WorkflowEvent,
  type WorkflowEvents,
  type WorkflowInput,
  type WorkflowInputProblem,
} from "./workflows";

/*
 * Schema of each body's own SQLite database, one list of statements per version. A version is never edited after it
 * ships; later stages append a new list (S4 mail, S6 channels, S9 schedules).
 */
const MIGRATIONS: readonly (readonly string[])[] = [
  [
    // One row: who owns this agent, the last level the API gave, and the two switches. `off` and level 'off' always
    // agree, and the database refuses a row where they do not.
    `CREATE TABLE body_state (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       name TEXT NOT NULL,
       user_id TEXT NOT NULL,
       level TEXT NOT NULL CHECK (level IN ('visitor', 'verified', 'facts', 'off')),
       stopped INTEGER NOT NULL DEFAULT 0 CHECK (stopped IN (0, 1)),
       off INTEGER NOT NULL DEFAULT 0 CHECK (off IN (0, 1)),
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       CHECK ((off = 1) = (level = 'off'))
     )`,
    `CREATE TABLE caps (
       day TEXT NOT NULL,
       kind TEXT NOT NULL,
       used INTEGER NOT NULL CHECK (used >= 0),
       PRIMARY KEY (day, kind)
     )`,
    // Mail lands here in S4. `from_address`, not `from`, because FROM is an SQL keyword every query would have to quote.
    `CREATE TABLE mailbox (
       id TEXT PRIMARY KEY,
       received_at INTEGER NOT NULL,
       from_address TEXT NOT NULL,
       subject TEXT NOT NULL,
       body_ref TEXT NOT NULL,
       status TEXT NOT NULL CHECK (status IN ('held', 'known', 'done'))
     )`,
    // Placeholders, so later stages add columns to tables that already exist on every body.
    `CREATE TABLE schedules (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL)`,
    `CREATE TABLE channels (kind TEXT PRIMARY KEY, created_at INTEGER NOT NULL)`,
  ],
  [
    // S2, the computer. The network mode lives here, not in the computer: the Outbound handler asks the body for every
    // request, so a change applies to the next request without touching the container. No row: packages (plan 4.4).
    `CREATE TABLE computer_settings (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       mode TEXT NOT NULL CHECK (mode IN ('off', 'packages', 'open')),
       updated_at INTEGER NOT NULL
     )`,
    // The last commands, for receipts. The command itself is kept only as its SHA-256 and the output not at all: both
    // can hold the owner's data, and they reach the API in the exec answer only.
    `CREATE TABLE computer_commands (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       started_at INTEGER NOT NULL,
       caps_day TEXT NOT NULL,
       cmd_sha256 TEXT NOT NULL,
       reserved_seconds INTEGER NOT NULL CHECK (reserved_seconds >= 0),
       status TEXT NOT NULL CHECK (status IN ('running', 'done', 'refused', 'failed')),
       ms INTEGER,
       exit_code INTEGER,
       bytes_out INTEGER,
       charged_seconds INTEGER,
       session_started_at INTEGER
     )`,
    // The agent's own keys, added by the Outbound handler per host and never inside the computer. Nothing writes here
    // yet: the owner's consent screen that sets them comes in a later stage.
    `CREATE TABLE computer_keys (
       host TEXT PRIMARY KEY,
       header TEXT NOT NULL,
       value TEXT NOT NULL,
       created_at INTEGER NOT NULL
     )`,
    // Present while the body has switched itself off but has not yet marked its directory row off.
    `CREATE TABLE directory_off_pending (id INTEGER PRIMARY KEY CHECK (id = 1), since INTEGER NOT NULL)`,
  ],
  [
    // S9, the owner's schedules (plan 4.8). The S1 placeholder never held a row (nothing wrote to it), so it is
    // replaced by the real table instead of given columns that SQLite could only add as nullable. When a schedule
    // fires next lives in the Agents SDK's job queue (this.schedule), keyed by the schedule's id in its payload; this
    // table keeps what the owner made and what its last fire came to. `once_at` is in ms, `daily_time` is HH:MM UTC.
    `DROP TABLE schedules`,
    `CREATE TABLE schedules (
       id TEXT PRIMARY KEY,
       task TEXT NOT NULL,
       kind TEXT NOT NULL CHECK (kind IN ('once', 'daily')),
       once_at INTEGER,
       daily_time TEXT,
       created_at INTEGER NOT NULL,
       last_run_at INTEGER,
       last_outcome TEXT CHECK (last_outcome IN ('sent', 'retrying', 'failed', 'stopped', 'off', 'level')),
       CHECK ((kind = 'once') = (once_at IS NOT NULL)),
       CHECK ((kind = 'daily') = (daily_time IS NOT NULL))
     )`,
  ],
  [
    // S4, mail (plan 4.6). The S1 placeholder `mailbox` never held a row (no statement ever wrote to it: `git log -S
    // "INTO mailbox"` finds nothing), so it is replaced like the schedules placeholder. Times are ms. `from_address` is
    // what the owner is shown: the From address, else the envelope sender, else empty. Known or held is decided once,
    // on arrival, and kept in `arrived_as`; the owner marking a mail done or opening it again never sends it to the
    // brain, which is why `state` can only be `done` or what it arrived as. `thread_refs` holds the message ids of the
    // mail's References field, space-separated (an id holds no space), for the threading headers of a reply.
    `DROP TABLE mailbox`,
    `CREATE TABLE mailbox (
       id TEXT PRIMARY KEY,
       received_at INTEGER NOT NULL,
       from_address TEXT NOT NULL,
       subject TEXT NOT NULL,
       excerpt TEXT NOT NULL,
       excerpt_truncated INTEGER NOT NULL CHECK (excerpt_truncated IN (0, 1)),
       message_id TEXT,
       thread_refs TEXT NOT NULL,
       dmarc TEXT NOT NULL CHECK (dmarc IN ('pass', 'fail', 'none', 'temperror', 'permerror', 'unavailable')),
       arrived_as TEXT NOT NULL CHECK (arrived_as IN ('held', 'known')),
       state TEXT NOT NULL CHECK (state IN ('held', 'known', 'done')),
       held_reason TEXT CHECK (held_reason IN ('sender', 'dmarc', 'level', 'stopped')),
       delivery TEXT CHECK (delivery IN ('sent', 'retrying', 'failed', 'refused')),
       size INTEGER NOT NULL CHECK (size >= 0),
       CHECK ((arrived_as = 'held') = (held_reason IS NOT NULL)),
       CHECK (state = 'done' OR state = arrived_as)
     )`,
    `CREATE INDEX mailbox_by_time ON mailbox (received_at)`,
    // The owner's known senders: plain lower-case addresses (src/mail.ts, parseAddress).
    `CREATE TABLE mail_known_senders (address TEXT PRIMARY KEY, added_at INTEGER NOT NULL)`,
    // Each send the API asked for, by its send id, so a request sent again never sends again. The text is not kept:
    // it can hold the owner's data, and it reaches the body in the send request only.
    `CREATE TABLE mail_sent (
       send_id TEXT PRIMARY KEY,
       sent_at INTEGER NOT NULL,
       caps_day TEXT NOT NULL,
       from_address TEXT NOT NULL,
       to_address TEXT NOT NULL,
       subject TEXT NOT NULL,
       in_reply_to TEXT,
       status TEXT NOT NULL CHECK (status IN ('sending', 'sent', 'failed', 'unknown')),
       message_id TEXT,
       error_code TEXT
     )`,
  ],
  [
    // Held-mail notices to the API, counted per clock hour so a flood of held mail cannot fill the owner's receipts
    // (src/mail.ts, HELD_NOTICES_PER_HOUR). One row: the hour counted (ms / HOUR_MS), the notices posted in it, the
    // held mails since the last notice that got none, which the next notice carries, and the newest of those, whose
    // own notice the next hour's flush posts when no held mail comes to carry the count (flushHeldNotices).
    `CREATE TABLE mail_held_notices (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       hour INTEGER NOT NULL,
       posted INTEGER NOT NULL CHECK (posted >= 0),
       unreported INTEGER NOT NULL CHECK (unreported >= 0),
       unreported_mail TEXT
     )`,
  ],
  [
    // The owner's workflows (spec "Workflows and live view", section 1). One JSON document per workflow
    // (src/workflows.ts, readStoredWorkflow): its versions, runs and last test are only ever read and written whole,
    // and at most MAX_WORKFLOWS exist. When a schedule trigger fires next lives in the Agents SDK's job queue, keyed by
    // the workflow's id in its payload, as an owner's schedule's does.
    `CREATE TABLE workflows (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, doc TEXT NOT NULL)`,
  ],
];

/* Usage rows older than this are deleted on the next write; caps only ever read today's row. */
const CAPS_KEPT_DAYS = 31;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/* Command rows kept per body; the sessions route reads at most SESSIONS_MAX_LIMIT of them. */
const COMMANDS_KEPT = 200;
/* Send rows kept per body: well over a month at the daily cap of mail_sent. */
const MAIL_SENT_KEPT = 1000;
export const SESSIONS_MAX_LIMIT = 100;

/* Matches an HTTP header name: one or more RFC 9110 token characters. A stored key with any other name is not added. */
const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/* Headers that frame or route the request; a stored key may never replace them. */
const UNINJECTABLE_HEADERS: ReadonlySet<string> = new Set(["host", "content-length", "transfer-encoding", "connection"]);

function migrate(storage: DurableObjectStorage): void {
  storage.transactionSync(() => {
    storage.sql.exec("CREATE TABLE IF NOT EXISTS body_schema (version INTEGER NOT NULL)");
    const row = storage.sql.exec("SELECT version FROM body_schema").toArray()[0];
    const current = typeof row?.["version"] === "number" ? row["version"] : 0;
    if (row === undefined) storage.sql.exec("INSERT INTO body_schema (version) VALUES (0)");
    for (let version = current; version < MIGRATIONS.length; version += 1) {
      for (const statement of MIGRATIONS[version] ?? []) storage.sql.exec(statement);
    }
    if (current < MIGRATIONS.length) storage.sql.exec("UPDATE body_schema SET version = ?", MIGRATIONS.length);
  });
}

interface BodyState extends BodySnapshot {
  readonly name: string;
  readonly userId: string;
}

function parseState(row: Record<string, SqlStorageValue>): BodyState {
  const { name, user_id: userId, level, stopped, off } = row;
  const parsedLevel = parseLevel(level);
  if (typeof name !== "string" || typeof userId !== "string" || parsedLevel === null) {
    throw new Error("body_state row has an unexpected shape");
  }
  return { name, userId, level: parsedLevel, stopped: stopped === 1, off: off === 1 };
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Whole seconds, rounded up, and at least one: every command costs something against the daily cap. */
function secondsCharged(durationMs: number): number {
  return Math.max(1, Math.ceil(durationMs / 1000));
}

function numberOrNull(value: SqlStorageValue | undefined): number | null {
  return typeof value === "number" ? value : null;
}

export interface CapUsage {
  readonly used: number;
  readonly cap: number;
  readonly remaining: number;
}

export interface BodyView {
  readonly name: string;
  readonly level: Level;
  readonly stopped: boolean;
  readonly off: boolean;
  readonly capsDay: string;
  readonly caps: Readonly<Record<CapKind, CapUsage>>;
}

export interface InitInput {
  readonly name: string;
  readonly userId: string;
  readonly level: LiveLevel;
  readonly now: number;
}

export type InitResult = { readonly ok: true } | { readonly ok: false; readonly reason: "other_owner" | "off" };

/** Who the directory says an agent belongs to. */
export interface BodyOwner {
  readonly name: string;
  readonly userId: string;
}

export type SwitchOffResult = { readonly ok: true } | { readonly ok: false; readonly reason: "other_owner" };

export type SwitchResult<T> = ({ readonly ok: true } & T) | { readonly ok: false; readonly reason: "missing" | "off" };

export type CapRefusal = { readonly ok: false; readonly reason: "cap"; readonly day: string } & CapUsage;

export type UsageResult =
  | ({ readonly ok: true; readonly day: string } & CapUsage)
  | CapRefusal
  | { readonly ok: false; readonly reason: Refusal };

export interface GuardOptions {
  /** Ask the API for the current level first. On by default: plan section 7 re-checks before every wake, run and send. */
  readonly recheck?: boolean;
}

/** Why a computer call was refused: the guard's reasons, then the computer's own. */
export type ComputerRefusalReason =
  | Refusal
  | "stopping"
  | "busy"
  | "not_running"
  | "command_running"
  | "start_failed"
  | "unavailable";
export type ComputerRefused = { readonly ok: false; readonly reason: ComputerRefusalReason };

/** A market file copied out of /workspace, or why not: the computer's refusals, the day's cap, or the file itself. */
export type MarketFileOutcome = FileExport | ComputerRefused | CapRefusal;

export interface ExecInput {
  readonly cmd: string;
  readonly timeoutSec: number;
  /** Where the computer keeps the output as it comes, for the output route; left out, nothing is kept. */
  readonly streamId?: string;
  /** Keep stdout as bytes up to this many (src/computer.ts ExecRequest). Set by the body itself only, never a route. */
  readonly rawStdoutCapBytes?: number;
}

export type OutputOutcome = ({ readonly ok: true } & OutputRead) | { readonly ok: false; readonly reason: "missing" };

/** The three fields of a workflow save, as the route read them; the body judges them (src/workflows.ts). */
export interface WorkflowRequest {
  readonly name: unknown;
  readonly steps: unknown;
  readonly trigger: unknown;
}

export type WorkflowRefusal =
  | Refusal
  | WorkflowInputProblem
  | "limit"
  | "workflow_not_found"
  | "not_live"
  | "not_paused"
  | "testing"
  | "run_not_found"
  | "nothing_to_change";

export type WorkflowOutcome = { readonly ok: true; readonly workflow: Workflow } | { readonly ok: false; readonly reason: WorkflowRefusal };

export type WorkflowListOutcome =
  | { readonly ok: true; readonly workflows: readonly Workflow[] }
  | { readonly ok: false; readonly reason: "missing" };

export type WorkflowRunOutcome = { readonly ok: true; readonly runId: string } | { readonly ok: false; readonly reason: WorkflowRefusal };

export type DeleteWorkflowOutcome = { readonly ok: true; readonly removed: boolean } | { readonly ok: false; readonly reason: "missing" };

/** not_found covers every hook that is unknown, not live, or whose agent may not wake: the door says nothing more. */
export type WebhookOutcome = { readonly ok: true; readonly runId: string } | { readonly ok: false; readonly reason: "not_found" | "cap" };

/** What a scheduled fire of a workflow came to; `stale` for a job that no longer matches a live workflow. */
export type WorkflowFire = "fired" | "skipped" | "stale" | "off";

/** Why a run did not start, for the owner. Never anything the run was given. */
const SKIPPED_SUMMARIES: Readonly<Record<"stopped" | "level", string>> = {
  stopped: "Not run: the agent was stopped.",
  level: "Not run: the owner's level does not allow the agent to wake on its own.",
};
const UNDELIVERED_SUMMARY = "Not run: the agent could not be reached to start it.";

type LaunchResult = { readonly ok: true; readonly runId: string } | { readonly ok: false; readonly reason: "workflow_not_found" | "not_live" | "testing" };

export type ExecOutcome =
  | {
      readonly ok: true;
      readonly result: ExecResult;
      /** The time limit applied: the one asked for, or less when fewer computer seconds remain today. */
      readonly timeoutSec: number;
      readonly chargedSeconds: number;
      readonly cmdSha256: string;
      readonly mode: NetworkMode;
    }
  | ComputerRefused
  | CapRefusal;

export type ComputerStatusOutcome =
  | {
      readonly ok: true;
      readonly state: "active" | "stopped" | "off";
      readonly level: Level;
      readonly mode: NetworkMode;
      readonly computer: StatusReport;
    }
  | { readonly ok: false; readonly reason: "missing" };

/** The body's answer when the computer charges its awake time. */
export interface AwakeCharge {
  /** Computer seconds left today; 0 for an agent that is off or not set up, so its computer stops (fail closed). */
  readonly remaining: number;
  /** Commands between their reservation and their settlement. Their whole time limit counts as used until they settle. */
  readonly commandsInFlight: number;
}

export type SaveOutcome = { readonly ok: true; readonly saved: SaveTiming } | ComputerRefused;
export type StopOutcome = { readonly ok: true; readonly state: StopReport["state"] } | ComputerRefused;
export type ModeOutcome = { readonly ok: true; readonly mode: NetworkMode } | ComputerRefused;

export interface CommandRecord {
  readonly startedAt: number;
  readonly ms: number | null;
  readonly exitCode: number | null;
  readonly cmdSha256: string;
  readonly bytesOut: number | null;
  readonly chargedSeconds: number | null;
  readonly sessionStartedAt: number | null;
  readonly status: string;
}

export type SessionsOutcome =
  | { readonly ok: true; readonly commands: readonly CommandRecord[] }
  | { readonly ok: false; readonly reason: "missing" };

/** One of the owner's schedules as the body keeps it, with when it fires next (null: it will not fire again). */
export interface OwnerSchedule {
  readonly id: string;
  readonly task: string;
  readonly when: ScheduleWhen;
  readonly createdAt: number;
  readonly lastRunAt: number | null;
  readonly lastOutcome: ScheduleOutcome | null;
  readonly nextRunAt: number | null;
}

/** The two fields of a create, as the route read them from the request; the body judges them (src/schedules.ts). */
export interface ScheduleRequest {
  readonly task: unknown;
  readonly when: unknown;
}

export type CreateScheduleOutcome =
  | { readonly ok: true; readonly schedule: OwnerSchedule }
  | { readonly ok: false; readonly reason: ScheduleInputProblem | Refusal | "limit" };

export type ListSchedulesOutcome =
  | { readonly ok: true; readonly schedules: readonly OwnerSchedule[] }
  | { readonly ok: false; readonly reason: "missing" };

export type DeleteScheduleOutcome =
  | { readonly ok: true; readonly removed: boolean }
  | { readonly ok: false; readonly reason: "missing" };

export type ReceiveOutcome =
  | { readonly ok: true; readonly id: string; readonly state: MailState; readonly duplicate: boolean }
  /** flood: the sender has had HELD_PER_SENDER_PER_HOUR mails held for who they are in the last hour. */
  | { readonly ok: false; readonly reason: "missing" | "off" | "flood" };

/**
 * Whether a kept mail is reported to the API, and for a held one how many held mails before it got no notice. A mail
 * that is not reported names the hour whose start flushes the count, when it is the first since the last notice.
 */
type MailReport =
  | { readonly post: true; readonly unreported: number }
  | { readonly post: false; readonly flushHour: number | null };

/** The mail_held_notices row as of one clock hour. */
interface HeldNoticeCount {
  readonly hour: number;
  readonly posted: number;
  readonly unreported: number;
  /** The newest held mail counted in `unreported`; null once a notice or a flush has carried the count. */
  readonly unreportedMail: string | null;
}

export type MailListOutcome =
  | {
      readonly ok: true;
      /** The agent's own address; null while MAIL_DOMAIN is not set. */
      readonly address: string | null;
      readonly mail: readonly MailRecord[];
      /** How many mails wait as held, whatever the page asked for. */
      readonly held: number;
    }
  | { readonly ok: false; readonly reason: "missing" };

export type MailStateOutcome =
  | { readonly ok: true; readonly mail: MailRecord }
  | { readonly ok: false; readonly reason: "missing" | "mail_not_found" | "state_invalid" };

export type MailReadOutcome =
  | { readonly ok: true; readonly mail: MailRecord }
  | { readonly ok: false; readonly reason: "missing" | "mail_not_found" };

export type KnownSendersOutcome =
  | { readonly ok: true; readonly senders: readonly string[] }
  | { readonly ok: false; readonly reason: "missing" | "off" };

export type SendMailOutcome =
  | ({
      readonly ok: true;
      readonly from: string;
      readonly to: string;
      readonly messageId: string;
      /** This send id was sent before; nothing was sent now. */
      readonly duplicate: boolean;
      readonly day: string;
    } & CapUsage)
  | CapRefusal
  | {
      readonly ok: false;
      readonly reason:
        | Refusal
        | "not_configured"
        | "from_changed"
        | "in_reply_to_unknown"
        | "in_progress"
        | "send_failed"
        | "send_unknown";
      /** For send_failed: the mail service's own code (E_...), or "malformed". */
      readonly code?: string;
    };

/* The scheduler callback for the one retry of a mail's delivery to the API. */
const MAIL_RETRY_CALLBACK = "onMailRetry";
/* The scheduler callback that flushes the held-notice count at the start of the hour after held mail got no notice. */
const HELD_FLUSH_CALLBACK = "onHeldNoticeFlush";

/* The two scheduler callbacks below. Every SDK job of an owner's schedule names one of them. */
const DUE_CALLBACK = "onOwnerScheduleDue";
const RETRY_CALLBACK = "onOwnerScheduleRetry";
const SCHEDULE_CALLBACKS: ReadonlySet<string> = new Set([DUE_CALLBACK, RETRY_CALLBACK]);
/* The scheduler callbacks of workflows: a schedule trigger's due time, and the one retry of an undelivered event. */
const WORKFLOW_DUE_CALLBACK = "onOwnerWorkflowDue";
const WORKFLOW_RETRY_CALLBACK = "onOwnerWorkflowRetry";
const WORKFLOW_CALLBACKS: ReadonlySet<string> = new Set([WORKFLOW_DUE_CALLBACK, WORKFLOW_RETRY_CALLBACK]);
/*
 * The SDK retries a callback that throws, three times by default, inside the same alarm. A fire that throws has an
 * error in this code, not in the API, and must not post the event again; the one retry a fire can get is set here, as
 * a job of its own (RETRY_DELAY_SECONDS).
 */
const ONE_ATTEMPT = { retry: { maxAttempts: 1 } } as const;

interface Check {
  readonly result: GuardResult;
  /** The re-check's answer, when one was made. */
  readonly reading?: LevelReading;
}

interface ReservedSeconds {
  readonly ok: true;
  readonly id: number;
  readonly name: string;
  readonly day: string;
  readonly seconds: number;
}

type Reservation = ReservedSeconds | CapRefusal | { readonly ok: false; readonly reason: Refusal };

interface Settlement {
  readonly status: "done" | "refused" | "failed";
  readonly chargedSeconds: number;
  readonly ms?: number;
  readonly exitCode?: number | null;
  readonly bytesOut?: number;
  readonly sessionStartedAt?: number | null;
}

const COMPUTER_REFUSALS: Readonly<Record<ComputerRefusalCode, ComputerRefusalReason>> = {
  off: "off",
  stopping: "stopping",
  busy: "busy",
  not_running: "not_running",
  command_running: "command_running",
  start_failed: "start_failed",
  no_container: "unavailable",
};

/*
 * An exec the computer refused never started, so no container to run it on is as definite as a start that failed: the
 * API is told nothing ran. "May have run" is left for an exec that threw.
 */
const EXEC_REFUSALS: Readonly<Record<ComputerRefusalCode, ComputerRefusalReason>> = {
  ...COMPUTER_REFUSALS,
  no_container: "start_failed",
};

/**
 * One body per agent, addressed by the agent's name. Reached only through the Worker's own route table over RPC;
 * the Agents SDK's default routes are not mounted, and the HTTP and WebSocket doors of the object itself answer
 * nothing (see onRequest and onConnect). It owns the guard for everything the agent does, its computer included: the
 * computer is reached only from here.
 */
export class AgentBody extends Agent<Env> {
  /** Replaceable so tests can stand in for the API; production always reads it over the API's service binding. */
  levelSource: LevelSource;
  /** Replaceable so tests can stand in for the API's event route; production posts over the API's service binding. */
  scheduleEvents: ScheduleEvents;
  /** Replaceable so tests can stand in for the API's mail event and held-mail routes. */
  mailEvents: MailEvents;
  /** Replaceable so tests can stand in for the Email Service binding; production sends through env.MAIL_OUT. */
  mailSender: MailSender;
  /** Replaceable so tests can stand in for the API's event route for workflow runs. */
  workflowEvents: WorkflowEvents;
  /** Commands reserved and not yet settled. Memory only: a body that restarts has none, since their calls died with it. */
  #commandsInFlight = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    migrate(ctx.storage);
    this.levelSource = new HttpLevelSource({ api: env.API, apiKey: env.API_KEY });
    this.scheduleEvents = new HttpScheduleEvents({ api: env.API, apiKey: env.API_KEY });
    this.mailEvents = new HttpMailEvents({ api: env.API, apiKey: env.API_KEY });
    this.mailSender = new BindingMailSender(env.MAIL_OUT);
    this.workflowEvents = new HttpWorkflowEvents({ api: env.API, apiKey: env.API_KEY });
  }

  // Nothing routes a request to this object's own fetch. If a later change ever did by mistake, it gets nothing.
  override onRequest(): Response {
    return new Response(null, { status: 404 });
  }

  override shouldSendProtocolMessages(): boolean {
    return false;
  }

  override onConnect(connection: Connection): void {
    connection.close(1008, "not found");
  }

  /** Set up the body for its owner, or confirm it is already theirs. Safe to call again with the same input. */
  init(input: InitInput): InitResult {
    return this.ctx.storage.transactionSync((): InitResult => {
      const current = this.#readState();
      if (current !== null) {
        if (current.userId !== input.userId || current.name !== input.name) return { ok: false, reason: "other_owner" };
        if (current.off) return { ok: false, reason: "off" };
        this.#sql("UPDATE body_state SET level = ?, updated_at = ? WHERE id = 1", input.level, input.now);
        return { ok: true };
      }
      this.#sql(
        `INSERT INTO body_state (id, name, user_id, level, stopped, off, created_at, updated_at)
         VALUES (1, ?, ?, ?, 0, 0, ?, ?)`,
        input.name,
        input.userId,
        input.level,
        input.now,
        input.now,
      );
      return { ok: true };
    });
  }

  view(now: number = Date.now()): BodyView | null {
    const state = this.#readState();
    if (state === null) return null;
    const day = utcDay(now);
    const usage = (kind: CapKind): CapUsage => {
      const used = this.#usedOn(day, kind);
      const cap = DAILY_CAPS[kind];
      return { used, cap, remaining: Math.max(0, cap - used) };
    };
    const caps: Record<CapKind, CapUsage> = {
      computer_seconds: usage("computer_seconds"),
      outbound_requests: usage("outbound_requests"),
      mail_sent: usage("mail_sent"),
    };
    return { name: state.name, level: state.level, stopped: state.stopped, off: state.off, capsDay: day, caps };
  }

  /**
   * The API pushes the level `level_of` returned. "off" switches the agent off for good and destroys its computer
   * without a save, every time it is sent: a resend after a failed destroy finishes the job, so a failure here throws
   * (the route answers 500 and the API sends again).
   */
  async setLevel(level: Level, now: number = Date.now()): Promise<SwitchResult<{ readonly level: Level }>> {
    const result = this.ctx.storage.transactionSync((): SwitchResult<{ readonly level: Level }> => {
      const current = this.#readState();
      if (current === null) return { ok: false, reason: "missing" };
      if (current.off) return level === "off" ? { ok: true, level: "off" } : { ok: false, reason: "off" };
      this.#writeLevel(current, level, now, "api");
      return { ok: true, level };
    });
    if (result.ok && result.level === "off") await this.#disableComputer(true);
    if (result.ok && result.level !== "facts") await this.#closeBrowser(result.level === "off" ? "off" : "level");
    return result;
  }

  /**
   * Off for an agent whose create has not finished. A body that is not set up yet is set up already off, so a create
   * still running finds it off at its init and cannot bring it up. A body set up for another owner is left alone.
   */
  async switchOffUnfinished(owner: BodyOwner, now: number = Date.now()): Promise<SwitchOffResult> {
    const result = this.ctx.storage.transactionSync((): SwitchOffResult => {
      const current = this.#readState();
      if (current === null) {
        this.#sql(
          `INSERT INTO body_state (id, name, user_id, level, stopped, off, created_at, updated_at)
           VALUES (1, ?, ?, 'off', 0, 1, ?, ?)`,
          owner.name,
          owner.userId,
          now,
          now,
        );
        logInfo("agent_off", { name: owner.name, via: "api_unfinished" });
        return { ok: true };
      }
      if (current.userId !== owner.userId || current.name !== owner.name) return { ok: false, reason: "other_owner" };
      if (!current.off) this.#writeLevel(current, "off", now, "api");
      return { ok: true };
    });
    if (result.ok) await this.#disableComputer(true);
    return result;
  }

  /**
   * "Stop now": takes effect for the next call, and stays across restarts until resumed. Stopping also asks the
   * computer to save and stop; resume does not start it again (the next command does).
   */
  async setStopped(stopped: boolean, now: number = Date.now()): Promise<SwitchResult<{ readonly stopped: boolean }>> {
    const result = this.ctx.storage.transactionSync((): SwitchResult<{ readonly stopped: boolean }> => {
      const current = this.#readState();
      if (current === null) return { ok: false, reason: "missing" };
      if (current.off) return { ok: false, reason: "off" };
      this.#sql("UPDATE body_state SET stopped = ?, updated_at = ? WHERE id = 1", stopped ? 1 : 0, now);
      if (current.stopped !== stopped) logInfo(stopped ? "agent_stopped" : "agent_resumed", { name: current.name });
      return { ok: true, stopped };
    });
    if (result.ok && stopped) {
      await this.#stopComputerAfterStopNow();
      await this.#closeBrowser("stopped");
    }
    return result;
  }

  /**
   * Add `amount` to today's use of one cap, or refuse and add nothing. Runs as one SQLite transaction with no await
   * inside, so two calls at once can never both pass the cap.
   */
  addUsage(kind: CapKind, amount: number, now: number = Date.now()): UsageResult {
    // The Worker validates amounts already; a negative one reaching here would lower the count, so refuse it again.
    if (!Number.isSafeInteger(amount) || amount < 1) throw new RangeError("usage amount must be a positive integer");
    return this.ctx.storage.transactionSync((): UsageResult => {
      const verdict = decide(this.#readState(), CAP_POWER[kind]);
      if (!verdict.allowed) return { ok: false, reason: verdict.reason };
      return this.#countWithinCap(kind, amount, now);
    });
  }

  /**
   * The check every action calls before it acts: refuses when the agent is off, stopped, or below the level the power
   * needs. With `recheck` (the default) it first asks the API for the current level, and state is read again after
   * that wait, so a "Stop now" or an off that arrives meanwhile still wins.
   */
  async guard(power: Power, options: GuardOptions = {}): Promise<GuardResult> {
    return (await this.#check(power, options)).result;
  }

  // ---- The computer (plan 4.4). Every call is guarded here; the computer itself decides nothing about levels. ----

  /**
   * Runs one command. Re-checks the level first (a wake and a run both need it, plan section 7), moves an open network
   * back to packages when that re-check does not confirm facts, and reserves computer seconds before the command
   * starts: the time limit becomes at most what is left today, so two commands at once can never pass the daily cap
   * together. The reservation is settled to the command's real duration afterwards.
   */
  async computerExec(input: ExecInput): Promise<ExecOutcome> {
    const check = await this.#check("computer_run", {});
    if (!check.result.allowed) return this.#refuseComputer(check.result.reason);
    // The open web is judged with the same reading as the run. A re-check that failed confirms no facts (levels.ts
    // drops facts powers on one), so an open computer goes back to packages before the command, as on a level drop.
    const state = this.#readState();
    if (state !== null && !decide(state, "open_web", check.reading).allowed) this.#lowerOpenMode(state.name, "exec");
    const cmdSha256 = await sha256Hex(input.cmd);
    const reservation = this.#reserveSeconds(input.timeoutSec, cmdSha256, Date.now());
    if (!reservation.ok) return reservation.reason === "cap" ? reservation : this.#refuseComputer(reservation.reason);
    this.#commandsInFlight += 1;
    try {
      return await this.#runReserved(reservation, input, cmdSha256);
    } finally {
      this.#commandsInFlight -= 1;
    }
  }

  /**
   * A command's output so far, as the computer keeps it for its stream id. Answers in every state, like status: it is
   * the owner's own command, and reading it wakes nothing.
   */
  async computerOutput(streamId: string, from: number): Promise<OutputOutcome> {
    const state = this.#readState();
    if (state === null) return { ok: false, reason: "missing" };
    const read = await this.#computer(state.name).output(streamId, from);
    return { ok: true, ...read };
  }

  /**
   * The computer's awake time that no command paid for: its start and restore, saves, idle minutes, and whatever a
   * command left running in the background. Called by the computer's alarm. The time is already spent, so it counts
   * even past the cap, while stopped, or below the level that runs commands; the cap refuses the next command.
   */
  chargeComputerAwakeTime(seconds: number, now: number = Date.now()): AwakeCharge {
    if (!Number.isSafeInteger(seconds) || seconds < 0) throw new RangeError("awake seconds must be a whole number, 0 or more");
    return this.ctx.storage.transactionSync((): AwakeCharge => {
      const state = this.#readState();
      if (state === null || state.off) return { remaining: 0, commandsInFlight: 0 };
      const day = utcDay(now);
      if (seconds > 0) this.#adjustUsed(day, "computer_seconds", seconds, now);
      const remaining = Math.max(0, DAILY_CAPS.computer_seconds - this.#usedOn(day, "computer_seconds"));
      return { remaining, commandsInFlight: this.#commandsInFlight };
    });
  }

  /** What the computer is doing. Never wakes it, and answers for an agent that is off or stopped too. */
  async computerStatus(): Promise<ComputerStatusOutcome> {
    const state = this.#readState();
    if (state === null) return { ok: false, reason: "missing" };
    const computer = await this.#computer(state.name).status();
    const after = this.#readState() ?? state;
    return {
      ok: true,
      state: after.off ? "off" : after.stopped ? "stopped" : "active",
      level: after.level,
      mode: this.#readMode(),
      computer,
    };
  }

  /** Saves /workspace now. Never wakes the computer; refused while stopped, off or below a verified owner. */
  async computerSave(): Promise<SaveOutcome> {
    const check = await this.#check("computer_run", { recheck: false });
    if (!check.result.allowed) return this.#refuseComputer(check.result.reason);
    const state = this.#readState();
    if (state === null) return { ok: false, reason: "missing" };
    const outcome = await this.#computer(state.name).save();
    return outcome.ok ? { ok: true, saved: outcome.value } : this.#refuseComputer(COMPUTER_REFUSALS[outcome.error]);
  }

  /** Saves and stops the computer. Allowed at any level and while stopped: stopping is always the safe direction. */
  async computerStop(): Promise<StopOutcome> {
    const state = this.#readState();
    if (state === null) return { ok: false, reason: "missing" };
    if (state.off) return this.#refuseComputer("off");
    const report = await this.#computer(state.name).stop();
    return { ok: true, state: report.state };
  }

  /**
   * Sets the network mode. Off and packages lower what the computer may reach and need only a live agent. Open is the
   * open web, a facts power (plan 2.2, D5): the level is re-checked with the API first and decided again as the mode is
   * written, so a lower level pushed meanwhile still wins.
   */
  async computerSetMode(mode: NetworkMode): Promise<ModeOutcome> {
    if (mode === "open") {
      const check = await this.#check("open_web", {});
      if (!check.result.allowed) return this.#refuseComputer(check.result.reason);
    }
    const written = this.ctx.storage.transactionSync((): ModeOutcome => {
      const state = this.#readState();
      if (state === null) return { ok: false, reason: "missing" };
      if (state.off) return { ok: false, reason: "off" };
      if (mode === "open") {
        const verdict = decide(state, "open_web");
        if (!verdict.allowed) return { ok: false, reason: verdict.reason };
      }
      const previous = this.#readMode();
      this.#writeMode(mode, Date.now());
      if (previous !== mode) logInfo("computer_mode", { name: state.name, from: previous, to: mode });
      return { ok: true, mode };
    });
    return written.ok ? written : this.#refuseComputer(written.reason);
  }

  /** The last commands, newest first: when, how long, how they ended, the command's SHA-256. Never its text or output. */
  /**
   * Copies one file out of /workspace for a digital market listing (MARKET-SPEC section 4). It is a command like any
   * other: guarded as computer_run, counted against today's computer seconds and kept with the agent's commands. The
   * path must have passed parseWorkspacePath (src/market.ts); the script refuses links that lead out of /workspace.
   */
  async exportMarketFile(relativePath: string): Promise<MarketFileOutcome> {
    const outcome = await this.computerExec({
      cmd: fileExportScript(relativePath),
      timeoutSec: FILE_EXPORT_TIMEOUT_SEC,
      // One byte over the limit tells a file that grew past it after the size check.
      rawStdoutCapBytes: MAX_FILE_BYTES + 1,
    });
    if (!outcome.ok) return outcome;
    return readFileExport(outcome.result);
  }

  computerSessions(limit: number): SessionsOutcome {
    if (this.#readState() === null) return { ok: false, reason: "missing" };
    const bounded = Math.min(Math.max(1, Math.trunc(limit)), SESSIONS_MAX_LIMIT);
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT started_at, ms, exit_code, cmd_sha256, bytes_out, charged_seconds, session_started_at, status
         FROM computer_commands ORDER BY id DESC LIMIT ?`,
        bounded,
      )
      .toArray();
    return { ok: true, commands: rows.map(parseCommandRow) };
  }

  /**
   * One request leaving the computer, asked by the Outbound handler. Decides with the stored level (no re-check per
   * request; each exec re-checks) and the stored mode, and counts what it lets through against the daily cap, in one
   * transaction. Refused requests are not counted.
   */
  admitOutbound(summary: OutboundSummary, now: number = Date.now()): OutboundAdmission {
    if (!URL.canParse(summary.url)) return { allowed: false, status: 403, reason: "unparseable URL" };
    const url = new URL(summary.url);
    return this.ctx.storage.transactionSync((): OutboundAdmission => {
      const state = this.#readState();
      const verdict = decide(state, CAP_POWER.outbound_requests);
      if (state === null || !verdict.allowed) {
        return { allowed: false, status: 403, reason: `agent refused: ${verdict.allowed ? "missing" : verdict.reason}` };
      }
      const mode = this.#effectiveMode(state);
      const decision = decideOutbound(mode, { method: summary.method, url, contentType: summary.contentType });
      if (!decision.allowed) return { allowed: false, status: 403, reason: decision.reason };
      const counted = this.#countWithinCap("outbound_requests", 1, now);
      if (!counted.ok) {
        return {
          allowed: false,
          status: 429,
          reason: "daily outbound request cap reached",
          retryAfterSeconds: secondsUntilNextUtcDay(now),
        };
      }
      return { allowed: true, inject: this.#storedKeyFor(url) };
    });
  }

  // ---- The owner's schedules (plan 4.8). The Agents SDK's scheduler keeps when each fires, on this object's alarm:
  // AgentBody never sets or overrides an alarm of its own, and the computer's idle alarm belongs to AgentComputer,
  // another object with its own alarm. ----

  /**
   * Makes one schedule. Refused while the agent is stopped or off, and below a verified owner (schedule_wake); a stored
   * level that is too low is asked of the API again first, since the owner may have proved more since. At most
   * MAX_SCHEDULES, counted in the same transaction as the insert, so two creates at once never pass the limit together.
   * `now` is the clock the one-time window is judged by; tests pass their own.
   */
  async createOwnerSchedule(request: ScheduleRequest, now: number = Date.now()): Promise<CreateScheduleOutcome> {
    const spec = parseSchedule(request.task, request.when, now);
    if (!spec.ok) return spec;
    let verdict = await this.guard("schedule_wake", { recheck: false });
    if (!verdict.allowed && verdict.reason === "level") verdict = await this.guard("schedule_wake");
    if (!verdict.allowed) return { ok: false, reason: verdict.reason };

    const id = crypto.randomUUID();
    const refused = this.ctx.storage.transactionSync((): CreateScheduleOutcome | null => {
      // Decided again from storage: a Stop now or an off that landed while the level was read still wins.
      const state = this.#readState();
      const after = decide(state, "schedule_wake");
      if (state === null || !after.allowed) return { ok: false, reason: after.allowed ? "missing" : after.reason };
      if (this.#scheduleCount() >= MAX_SCHEDULES) return { ok: false, reason: "limit" };
      this.#sql(
        "INSERT INTO schedules (id, task, kind, once_at, daily_time, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        id,
        spec.task,
        spec.when.kind,
        spec.atMs,
        spec.when.kind === "daily" ? spec.when.time : null,
        now,
      );
      return null;
    });
    if (refused !== null) return refused;

    let armed: Schedule<unknown>;
    try {
      armed = await this.#arm(id, spec.when);
    } catch (error) {
      // Without its job the schedule would never fire, and the owner would be shown one that does nothing.
      this.#sql("DELETE FROM schedules WHERE id = ?", id);
      throw new Error("the schedule's job could not be set", { cause: error });
    }
    logInfo("schedule_created", { name: this.#readState()?.name ?? null, schedule: scheduleTag(id), kind: spec.when.kind });
    const schedule: OwnerSchedule = {
      id,
      task: spec.task,
      when: spec.when,
      createdAt: now,
      lastRunAt: null,
      lastOutcome: null,
      nextRunAt: armed.time * 1000,
    };
    return { ok: true, schedule };
  }

  /** The owner's schedules, oldest first, each with when it fires next. Answers in any state, off and stopped too. */
  async ownerSchedules(): Promise<ListSchedulesOutcome> {
    if (this.#readState() === null) return { ok: false, reason: "missing" };
    const nextRuns = await this.#nextRuns();
    // Read after the jobs, so a schedule made or deleted meanwhile is shown as it is now.
    const rows = this.ctx.storage.sql.exec(`SELECT ${SCHEDULE_COLUMNS} FROM schedules ORDER BY created_at, id`).toArray();
    const schedules = rows.map((raw): OwnerSchedule => {
      const row = parseScheduleRow(raw);
      return { ...row, nextRunAt: nextRuns.get(row.id) ?? null };
    });
    return { ok: true, schedules };
  }

  /**
   * Deletes one schedule and its jobs. Allowed in every state: removing a schedule only ever takes power away.
   * `removed` is false for a schedule that was not there, so sending a delete again is safe.
   */
  async deleteOwnerSchedule(id: string): Promise<DeleteScheduleOutcome> {
    const state = this.#readState();
    if (state === null) return { ok: false, reason: "missing" };
    const removed = this.ctx.storage.sql.exec("DELETE FROM schedules WHERE id = ? RETURNING id", id).toArray().length > 0;
    // Its jobs go even when the row was already gone, so a job left by a delete that failed half way goes too.
    await this.#cancelJobs((scheduleId) => scheduleId === id);
    if (removed) logInfo("schedule_deleted", { name: state.name, schedule: scheduleTag(id) });
    return { ok: true, removed };
  }

  /** Called by the Agents SDK's scheduler when an owner's schedule is due. Nothing else calls it. */
  async onOwnerScheduleDue(payload: unknown, schedule: Schedule<unknown>): Promise<void> {
    const scheduleId = payloadScheduleId(payload);
    if (scheduleId === null) {
      logWarning("schedule_job_malformed", { job: schedule.id });
      await this.cancelSchedule(schedule.id);
      return;
    }
    // The moment it was due, not the moment it ran: its retry sends the same, and the API runs one fire once. The SDK
    // hands a time of 0 only on its facet path, which a body never takes; the clock then stands in for it.
    const dueAt = schedule.time > 0 ? schedule.time * 1000 : Date.now();
    await this.runOwnerSchedule(scheduleId, dueAt, 1);
  }

  /** Called by the Agents SDK's scheduler for the one retry of a delivery that failed. Nothing else calls it. */
  async onOwnerScheduleRetry(payload: unknown, schedule: Schedule<unknown>): Promise<void> {
    const retry = retryPayload(payload);
    if (retry === null) {
      // A one-time job: it is gone once this returns.
      logWarning("schedule_job_malformed", { job: schedule.id });
      return;
    }
    await this.runOwnerSchedule(retry.scheduleId, retry.firedAtMs, 2);
  }

  /**
   * One fire of an owner's schedule: re-checks the level with the API (plan section 7, before every wake), and refuses
   * while stopped, off or below a verified owner without asking the API anything else. Otherwise it posts the event
   * and the brain decides what to do; the body never wakes the computer for a schedule. Public for the two callbacks
   * above and for tests. Returns what the fire came to, or null when there was no schedule to fire.
   */
  async runOwnerSchedule(scheduleId: string, firedAtMs: number, attempt: 1 | 2): Promise<ScheduleOutcome | null> {
    if (this.#readSchedule(scheduleId) === null) {
      // A job whose schedule is gone, left by a delete that could not cancel it. It goes now.
      await this.#cancelJobs((id) => id === scheduleId);
      return null;
    }
    const verdict = await this.guard("schedule_wake");
    // Read again after the re-check's wait: a delete that landed meanwhile leaves nothing to run.
    const row = this.#readSchedule(scheduleId);
    const state = this.#readState();
    if (row === null || state === null) return null;
    if (!verdict.allowed) return this.#refuseRun(row, state.name, verdict.reason, firedAtMs, attempt);
    const delivery = await this.scheduleEvents.send({
      user_id: state.userId,
      name: state.name,
      kind: "schedule",
      schedule_id: row.id,
      task: row.task,
      fired_at: new Date(firedAtMs).toISOString(),
    });
    return this.#settleRun(row, state.name, delivery, firedAtMs, attempt);
  }

  // ---- The owner's workflows (spec "Workflows and live view"). A save starts a test run; only a live workflow fires
  // on its trigger. Schedule triggers ride the Agents SDK's scheduler, beside the owner's schedules, on this object's
  // one alarm, which the SDK sets to the earliest job of all. ----

  /**
   * Saves a new workflow and starts its test. Refused while stopped or off and below a verified owner (schedule_wake,
   * re-checked with the API: the test is a wake). At most MAX_WORKFLOWS, counted in the transaction of the insert.
   */
  async createOwnerWorkflow(request: WorkflowRequest, now: number = Date.now()): Promise<WorkflowOutcome> {
    const spec = parseWorkflow(request.name, request.steps, request.trigger);
    if (!spec.ok) return spec;
    const verdict = await this.guard("schedule_wake");
    if (!verdict.allowed) return { ok: false, reason: verdict.reason };
    const id = newWorkflowId();
    const refused = this.ctx.storage.transactionSync((): WorkflowOutcome | null => {
      const state = this.#readState();
      const after = decide(state, "schedule_wake");
      if (state === null || !after.allowed) return { ok: false, reason: after.allowed ? "missing" : after.reason };
      if (this.#workflowCount() >= MAX_WORKFLOWS) return { ok: false, reason: "limit" };
      const workflow: Workflow = {
        id,
        ...spec.value,
        status: "draft",
        version: 1,
        versions: [],
        hookId: spec.value.trigger.kind === "webhook" ? newHookId() : null,
        lastTest: null,
        runs: [],
        nextRunAt: null,
        createdAt: now,
        updatedAt: now,
        outsideDay: "",
        outsideRuns: 0,
      };
      this.#sql("INSERT INTO workflows (id, created_at, doc) VALUES (?, ?, ?)", id, now, JSON.stringify(workflow));
      return null;
    });
    if (refused !== null) return refused;
    logInfo("workflow_created", { name: this.#readState()?.name ?? null, workflow: id });
    await this.#launchRun(id, "test", null, now);
    return this.#workflowAnswer(id);
  }

  /** The owner's workflows, oldest first. Answers in any state. */
  ownerWorkflows(): WorkflowListOutcome {
    if (this.#readState() === null) return { ok: false, reason: "missing" };
    return { ok: true, workflows: this.#readWorkflows() };
  }

  ownerWorkflow(id: string): WorkflowOutcome {
    if (this.#readState() === null) return { ok: false, reason: "missing" };
    return this.#workflowAnswer(id);
  }

  /**
   * Changes name, steps or trigger: a new version, back to draft, and a test starts. Changes that leave all three as
   * they are change nothing and start nothing. Guarded like a create, since the test is a wake.
   */
  async updateOwnerWorkflow(id: string, request: Partial<WorkflowRequest>, now: number = Date.now()): Promise<WorkflowOutcome> {
    const changes = parseChanges(request.name, request.steps, request.trigger);
    if (!changes.ok) return changes;
    if (Object.keys(changes.value).length === 0) return { ok: false, reason: "nothing_to_change" };
    const current = this.#readWorkflow(id);
    if (this.#readState() === null) return { ok: false, reason: "missing" };
    if (current === null) return { ok: false, reason: "workflow_not_found" };
    if (changesNothing(current, changes.value)) return { ok: true, workflow: current };
    const verdict = await this.guard("schedule_wake");
    if (!verdict.allowed) return { ok: false, reason: verdict.reason };
    const changed = this.ctx.storage.transactionSync((): boolean => {
      const workflow = this.#readWorkflow(id);
      if (workflow === null) return false;
      this.#writeWorkflow(withChanges(workflow, changes.value, now));
      return true;
    });
    if (!changed) return { ok: false, reason: "workflow_not_found" };
    logInfo("workflow_updated", { name: this.#readState()?.name ?? null, workflow: id });
    await this.#launchRun(id, "test", null, now);
    return this.#workflowAnswer(id);
  }

  /** Removes a workflow and its jobs. Allowed in every state; `removed` is false when it was not there. */
  async deleteOwnerWorkflow(id: string): Promise<DeleteWorkflowOutcome> {
    const state = this.#readState();
    if (state === null) return { ok: false, reason: "missing" };
    const removed = this.ctx.storage.sql.exec("DELETE FROM workflows WHERE id = ? RETURNING id", id).toArray().length > 0;
    await this.#cancelWorkflowJobs(id, WORKFLOW_CALLBACKS);
    if (removed) logInfo("workflow_deleted", { name: state.name, workflow: id });
    return { ok: true, removed };
  }

  /** Starts a test again, from any status but `testing` (src/workflows.ts, mayStartTest). Guarded like a create. */
  async testOwnerWorkflow(id: string, now: number = Date.now()): Promise<WorkflowOutcome> {
    if (this.#readState() === null) return { ok: false, reason: "missing" };
    if (this.#readWorkflow(id) === null) return { ok: false, reason: "workflow_not_found" };
    const verdict = await this.guard("schedule_wake");
    if (!verdict.allowed) return { ok: false, reason: verdict.reason };
    const launched = await this.#launchRun(id, "test", null, now);
    if (!launched.ok) return launched;
    return this.#workflowAnswer(id);
  }

  /** Runs a live workflow now, by the owner's hand. */
  async runOwnerWorkflowNow(id: string, now: number = Date.now()): Promise<WorkflowRunOutcome> {
    if (this.#readState() === null) return { ok: false, reason: "missing" };
    const workflow = this.#readWorkflow(id);
    if (workflow === null) return { ok: false, reason: "workflow_not_found" };
    if (workflow.status !== "live") return { ok: false, reason: "not_live" };
    const verdict = await this.guard("schedule_wake");
    if (!verdict.allowed) return { ok: false, reason: verdict.reason };
    return this.#launchRun(id, "manual", null, now);
  }

  /** live -> paused: it stops firing. Allowed in every state, since it only takes power away. */
  async pauseOwnerWorkflow(id: string, now: number = Date.now()): Promise<WorkflowOutcome> {
    if (this.#readState() === null) return { ok: false, reason: "missing" };
    const refused = this.ctx.storage.transactionSync((): WorkflowOutcome | null => {
      const workflow = this.#readWorkflow(id);
      if (workflow === null) return { ok: false, reason: "workflow_not_found" };
      if (workflow.status !== "live") return { ok: false, reason: "not_live" };
      this.#writeWorkflow({ ...workflow, status: "paused", nextRunAt: null, updatedAt: now });
      return null;
    });
    if (refused !== null) return refused;
    await this.#disarmWorkflow(id);
    return this.#workflowAnswer(id);
  }

  /** paused -> live, armed again. Refused once off; its fires are still guarded each time. */
  async resumeOwnerWorkflow(id: string, now: number = Date.now()): Promise<WorkflowOutcome> {
    const refused = this.ctx.storage.transactionSync((): WorkflowOutcome | null => {
      const state = this.#readState();
      if (state === null) return { ok: false, reason: "missing" };
      if (state.off) return { ok: false, reason: "off" };
      const workflow = this.#readWorkflow(id);
      if (workflow === null) return { ok: false, reason: "workflow_not_found" };
      if (workflow.status !== "paused") return { ok: false, reason: "not_paused" };
      this.#writeWorkflow({ ...workflow, status: "live", updatedAt: now });
      return null;
    });
    if (refused !== null) return refused;
    await this.#armWorkflow(id, now);
    return this.#workflowAnswer(id);
  }

  /**
   * The brain's report on one run (spec section 2). The current test's report decides live or failed_test; a schedule
   * trigger is armed once the workflow is live and has no next run yet, so a report sent again after an arming that
   * failed arms it then.
   */
  async reportOwnerWorkflowRun(id: string, runId: string, report: RunReport, now: number = Date.now()): Promise<WorkflowOutcome> {
    const state = this.#readState();
    if (state === null) return { ok: false, reason: "missing" };
    const result = this.ctx.storage.transactionSync((): WorkflowOutcome => {
      const workflow = this.#readWorkflow(id);
      if (workflow === null) return { ok: false, reason: "workflow_not_found" };
      const next = withReport(workflow, runId, report);
      if (next === null) return { ok: false, reason: "run_not_found" };
      this.#writeWorkflow(next);
      return { ok: true, workflow: next };
    });
    if (!result.ok) return result;
    const { workflow } = result;
    logInfo("workflow_reported", { name: state.name, workflow: id, run: runId, outcome: report.outcome, status: workflow.status });
    if (workflow.status === "live" && workflow.trigger.kind === "schedule" && workflow.nextRunAt === null) {
      await this.#armWorkflow(id, now);
    }
    return this.#workflowAnswer(id);
  }

  /**
   * The public webhook door's work. Every hook id kept is compared in constant time, without stopping at a match, so
   * the time taken does not tell which part of a guess was right. A hook that is unknown, not live, or whose agent is
   * off or below a verified owner is `not_found`, one answer for all. A stopped agent records the run as skipped.
   */
  async ownerWorkflowWebhook(hookId: string, body: string, now: number = Date.now()): Promise<WebhookOutcome> {
    const state = this.#readState();
    if (state === null || state.off) return { ok: false, reason: "not_found" };
    let matched: string | null = null;
    for (const workflow of this.#readWorkflows()) {
      if (workflow.hookId !== null && (await sameHookId(hookId, workflow.hookId))) matched = workflow.id;
    }
    if (matched === null) return { ok: false, reason: "not_found" };
    const id = matched;
    const counted = this.ctx.storage.transactionSync((): "ok" | "not_found" | "cap" => {
      const workflow = this.#readWorkflow(id);
      if (workflow === null || workflow.status !== "live" || workflow.trigger.kind !== "webhook") return "not_found";
      const raised = withOutsideRunCounted(workflow, utcDay(now));
      if (raised === null) return "cap";
      this.#writeWorkflow(raised);
      return "ok";
    });
    if (counted !== "ok") return { ok: false, reason: counted };
    const verdict = await this.guard("schedule_wake");
    if (!verdict.allowed) {
      if (verdict.reason !== "stopped") return { ok: false, reason: "not_found" };
      return { ok: true, runId: this.#recordSkipped(id, "webhook", "stopped", now) };
    }
    const launched = await this.#launchRun(id, "webhook", { body: cutText(body, MAX_WEBHOOK_INPUT_CHARS) }, now);
    return launched.ok ? launched : { ok: false, reason: "not_found" };
  }

  /** Called by the Agents SDK's scheduler when a workflow's schedule trigger is due. Nothing else calls it. */
  async onOwnerWorkflowDue(payload: unknown, schedule: Schedule<unknown>): Promise<void> {
    const id = payloadField(payload, "workflowId");
    const at = payloadField(payload, "at");
    if (typeof id !== "string" || typeof at !== "number" || !Number.isSafeInteger(at)) {
      // A one-time job: it is gone once this returns.
      logWarning("workflow_job_malformed", { job: schedule.id });
      return;
    }
    await this.runOwnerWorkflowSchedule(id, at);
  }

  /**
   * One scheduled fire. Only a live workflow with a schedule trigger due at `dueAt` fires: a job left from before a
   * change, a pause or a delete finds no match and does nothing. Re-checks the level (plan section 7, before every
   * wake); stopped or below verified records a skipped run and waits for the next time. Public for the callback above
   * and for tests.
   */
  async runOwnerWorkflowSchedule(id: string, dueAt: number, now: number = Date.now()): Promise<WorkflowFire> {
    const workflow = this.#readWorkflow(id);
    if (workflow === null || workflow.status !== "live" || workflow.trigger.kind !== "schedule" || workflow.nextRunAt !== dueAt) {
      return "stale";
    }
    const verdict = await this.guard("schedule_wake");
    let fire: WorkflowFire = "fired";
    if (!verdict.allowed) {
      if (verdict.reason === "off" || verdict.reason === "missing") {
        // Off is for good: nothing is armed again.
        this.#setNextRun(id, null);
        return "off";
      }
      this.#recordSkipped(id, "schedule", verdict.reason, dueAt);
      fire = "skipped";
    } else {
      await this.#launchRun(id, "schedule", null, dueAt);
    }
    try {
      await this.#armWorkflow(id, Math.max(now, dueAt));
    } catch (error) {
      // The workflow shows no next run, so the owner sees it will not fire again; a pause and resume arms it.
      logError("workflow_arm_failed", error, { workflow: id });
      this.#setNextRun(id, null);
    }
    return fire;
  }

  /** Called by the Agents SDK's scheduler for the one retry of an event that did not reach the API. */
  async onOwnerWorkflowRetry(payload: unknown, schedule: Schedule<unknown>): Promise<void> {
    const retry = workflowRetryPayload(payload);
    if (retry === null) {
      logWarning("workflow_job_malformed", { job: schedule.id });
      return;
    }
    await this.retryOwnerWorkflowRun(retry.workflowId, retry.runId, retry.input, retry.firedAt);
  }

  /**
   * The second and last try of a run's event. The run must still be waiting; the level is asked again (a new wake),
   * and a refusal ends the run (a test fails). Public for the callback above and for tests.
   */
  async retryOwnerWorkflowRun(id: string, runId: string, input: WorkflowInput | null, firedAt: number): Promise<void> {
    const workflow = this.#readWorkflow(id);
    const run = workflow?.runs.find((each) => each.runId === runId);
    const state = this.#readState();
    if (workflow === null || run === undefined || run.outcome !== "running" || state === null) return;
    const verdict = await this.guard("schedule_wake");
    if (!verdict.allowed) {
      this.#settleUndelivered(id, runId, run.trigger === "test");
      return;
    }
    const current = this.#readWorkflow(id);
    if (current === null) return;
    await this.#deliverWorkflowEvent(workflowEvent(state.name, state.userId, current, runId, run.trigger, input, firedAt), 2);
  }

  // ---- Mail (plan 4.6). Mail in is kept at any live level; only a known sender's mail at verified and above, not
  // stopped, reaches the brain. Mail out needs facts and the owner's yes, which the API holds (mcp/tools/mail.py). ----

  /**
   * Keeps one incoming mail and decides known or held. Known needs all three: DMARC passed by Email Routing's own
   * result, the From address on the owner's list, and guard("mail_in") passing (verified, not stopped, re-checked with
   * the API). Known mail goes to the brain as an event; held mail never does, and only its receipt notice (from and
   * subject) reaches the API, at most HELD_NOTICES_PER_HOUR an hour. Refused when there is no live body, or when a
   * stranger's address has had HELD_PER_SENDER_PER_HOUR mails held in the last hour; the handler answers both like an
   * unknown name. The same Message-ID from the same sender is kept once, so a sending server that retries adds nothing.
   */
  async receiveMail(incoming: IncomingMail, now: number = Date.now()): Promise<ReceiveOutcome> {
    const before = this.#readState();
    if (before === null) return { ok: false, reason: "missing" };
    if (before.off) {
      await this.#syncDirectoryOffIfPending();
      return { ok: false, reason: "off" };
    }
    const earlier = this.#duplicateMail(incoming);
    if (earlier !== null) return { ok: true, id: earlier.id, state: earlier.state, duplicate: true };

    let heldReason = this.#senderHeldReason(incoming);
    if (heldReason === null) {
      // Only a known sender's mail costs a re-check with the API: a stranger's is held whatever the level.
      const verdict = await this.guard("mail_in");
      if (!verdict.allowed) {
        if (verdict.reason === "off" || verdict.reason === "missing") return { ok: false, reason: verdict.reason };
        heldReason = verdict.reason;
      }
    }
    const id = crypto.randomUUID();
    const decided = heldReason;
    const noReport: MailReport = { post: false, flushHour: null };
    const stored = this.ctx.storage.transactionSync((): { readonly outcome: ReceiveOutcome; readonly report: MailReport } => {
      const state = this.#readState();
      if (state === null) return { outcome: { ok: false, reason: "missing" }, report: noReport };
      if (state.off) return { outcome: { ok: false, reason: "off" }, report: noReport };
      // Asked again here: the object takes other calls while the re-check waits on the API, and Email Routing hands
      // one message to the Worker once per recipient (ada@ and ada+work@), so the same mail can be inside this method
      // twice. Only the first to reach this transaction keeps it, and only that one reports it to the API.
      const raced = this.#duplicateMail(incoming);
      if (raced !== null) return { outcome: { ok: true, id: raced.id, state: raced.state, duplicate: true }, report: noReport };
      // Read again after the re-check's wait: a Stop now that landed meanwhile still holds the mail.
      const reason: HeldReason | null = decided ?? (state.stopped ? "stopped" : null);
      const arrivedAs = reason === null ? "known" : "held";
      if (reason === "sender" && this.#senderFlooding(incoming, now)) return { outcome: { ok: false, reason: "flood" }, report: noReport };
      this.#insertMail(id, incoming, arrivedAs, reason, now);
      const report: MailReport = arrivedAs === "known" ? { post: true, unreported: 0 } : this.#claimHeldNotice(id, now);
      return { outcome: { ok: true, id, state: arrivedAs, duplicate: false }, report };
    });
    const { outcome, report } = stored;
    if (outcome.ok && !outcome.duplicate) {
      if (report.post) await this.#deliverMail(id, 1, report.unreported);
      else {
        logInfo("mail_held_unreported", { name: before.name, mail: mailTag(id) });
        if (report.flushHour !== null) await this.#setHeldNoticeFlush(report.flushHour, before.name, now);
      }
      await this.#fireMailWorkflows(incoming, before.name, now);
    }
    return outcome;
  }

  /** The mailbox, newest first, `state` alone when given. Answers in every state, stopped and off included. */
  ownerMail(limit: number, state: MailState | null): MailListOutcome {
    const current = this.#readState();
    if (current === null) return { ok: false, reason: "missing" };
    const bounded = Math.min(Math.max(1, Math.trunc(limit)), MAX_LIST_LIMIT);
    const order = "ORDER BY received_at DESC, rowid DESC LIMIT ?";
    const rows =
      state === null
        ? this.ctx.storage.sql.exec(`SELECT ${MAIL_COLUMNS} FROM mailbox ${order}`, bounded).toArray()
        : this.ctx.storage.sql.exec(`SELECT ${MAIL_COLUMNS} FROM mailbox WHERE state = ? ${order}`, state, bounded).toArray();
    const held = this.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM mailbox WHERE state = 'held'").toArray()[0]?.["count"];
    if (typeof held !== "number") throw new Error("counting held mail returned no number");
    return { ok: true, address: this.#mailAddress(current.name), mail: rows.map((row) => publicMail(parseMailRow(row))), held };
  }

  /**
   * One mail by its id, wherever it is in the mailbox. The API checks each mail event by this, not by a page of the
   * newest: anyone can add held mail, so a burst of it would push a known mail off any page. Answers in every state.
   */
  ownerMailById(id: string): MailReadOutcome {
    if (this.#readState() === null) return { ok: false, reason: "missing" };
    const row = this.#readMail(id);
    return row === null ? { ok: false, reason: "mail_not_found" } : { ok: true, mail: publicMail(row) };
  }

  /**
   * The owner marks a mail done, or opens a done one again as what it arrived as. Nothing else: a held mail never
   * becomes known, so no change made here sends a mail to the brain. Allowed in every state.
   */
  setMailState(id: string, target: MailState): MailStateOutcome {
    return this.ctx.storage.transactionSync((): MailStateOutcome => {
      const state = this.#readState();
      if (state === null) return { ok: false, reason: "missing" };
      const row = this.#readMail(id);
      if (row === null) return { ok: false, reason: "mail_not_found" };
      if (target !== "done" && target !== row.arrivedAs) return { ok: false, reason: "state_invalid" };
      if (row.state !== target) this.#sql("UPDATE mailbox SET state = ? WHERE id = ?", target, id);
      return { ok: true, mail: publicMail({ ...row, state: target }) };
    });
  }

  /** The owner's known senders, sorted. */
  knownSenders(): KnownSendersOutcome {
    if (this.#readState() === null) return { ok: false, reason: "missing" };
    return { ok: true, senders: this.#readKnownSenders() };
  }

  /**
   * Replaces the owner's known senders with `senders` (already checked by src/mail.ts, parseKnownSenders). Allowed
   * while stopped, since it is the owner's own setting; refused once off, when no mail is taken any more.
   */
  setKnownSenders(senders: readonly string[], now: number = Date.now()): KnownSendersOutcome {
    return this.ctx.storage.transactionSync((): KnownSendersOutcome => {
      const state = this.#readState();
      if (state === null) return { ok: false, reason: "missing" };
      if (state.off) return { ok: false, reason: "off" };
      this.#sql("DELETE FROM mail_known_senders");
      for (const address of senders) this.#sql("INSERT INTO mail_known_senders (address, added_at) VALUES (?, ?)", address, now);
      logInfo("mail_known_senders_set", { name: state.name, count: senders.length });
      return { ok: true, senders: this.#readKnownSenders() };
    });
  }

  /**
   * Sends one mail the owner approved, From the agent's own address to one recipient. Re-checks mail_out with the
   * API first (facts, not stopped, not off; plan section 7, before every send), refuses when the agent's address is no
   * longer the one the owner was shown, and counts mail_sent against the daily cap in the same transaction that
   * records the send, so two sends at once never pass the cap together. A send the service refused is not counted;
   * one whose fate is unknown stays counted (fail closed). A send id seen before never sends again.
   */
  async sendMail(request: SendRequest, now: number = Date.now()): Promise<SendMailOutcome> {
    const domain = this.#mailDomain();
    if (domain === null || !this.mailSender.configured) return { ok: false, reason: "not_configured" };
    const earlier = this.#readSend(request.sendId);
    if (earlier !== null) return this.#earlierSendAnswer(earlier);
    const verdict = await this.guard("mail_out");
    if (!verdict.allowed) return { ok: false, reason: verdict.reason };

    const reserved = this.ctx.storage.transactionSync((): ReservedSend | SendMailOutcome => {
      const state = this.#readState();
      // Decided again from storage: a Stop now or an off that landed during the re-check still wins.
      const after = decide(state, "mail_out");
      if (state === null || !after.allowed) return { ok: false, reason: after.allowed ? "missing" : after.reason };
      const again = this.#readSend(request.sendId);
      if (again !== null) return this.#earlierSendAnswer(again);
      const from = agentAddress(state.name, domain);
      if (from !== request.from) return { ok: false, reason: "from_changed" };
      let headers: Record<string, string> = {};
      if (request.inReplyTo !== null) {
        const parent = this.#readMail(request.inReplyTo);
        if (parent === null) return { ok: false, reason: "in_reply_to_unknown" };
        headers = replyHeaders(parent.messageId, parent.threadRefs);
      }
      const counted = this.#countWithinCap("mail_sent", 1, now);
      if (!counted.ok) return counted;
      this.#sql(
        `INSERT INTO mail_sent (send_id, sent_at, caps_day, from_address, to_address, subject, in_reply_to, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'sending')`,
        request.sendId,
        now,
        counted.day,
        from,
        request.to,
        request.subject,
        request.inReplyTo,
      );
      this.#sql(
        "DELETE FROM mail_sent WHERE send_id IN (SELECT send_id FROM mail_sent ORDER BY sent_at DESC LIMIT -1 OFFSET ?)",
        MAIL_SENT_KEPT,
      );
      return { reserved: true, name: state.name, from, headers, usage: counted };
    });
    if (!("reserved" in reserved)) return reserved;
    return this.#sendReserved(request, reserved, now);
  }

  /** Called by the Agents SDK's scheduler for the one retry of a mail's delivery to the API. Nothing else calls it. */
  async onMailRetry(payload: unknown, schedule: Schedule<unknown>): Promise<void> {
    const mailId = payloadField(payload, "mailId");
    if (typeof mailId !== "string") {
      // A one-time job: it is gone once this returns.
      logWarning("mail_job_malformed", { job: schedule.id });
      return;
    }
    // A job set before notices carried a count has none.
    const unreported = payloadField(payload, "unreported");
    await this.#deliverMail(mailId, 2, typeof unreported === "number" && Number.isSafeInteger(unreported) && unreported > 0 ? unreported : 0);
  }

  /** Called by the Agents SDK's scheduler at the start of the hour after held mail got no notice. Nothing else calls it. */
  async onHeldNoticeFlush(payload: unknown, schedule: Schedule<unknown>): Promise<void> {
    const hour = payloadField(payload, "hour");
    if (typeof hour !== "number" || !Number.isSafeInteger(hour)) {
      // A one-time job: it is gone once this returns, and the count rides the next held mail's notice.
      logWarning("mail_job_malformed", { job: schedule.id });
      return;
    }
    // Its delay was counted on the clock that kept the mail, so the alarm can run a moment before the hour it is for.
    await this.flushHeldNotices(Math.max(Date.now(), hour * HOUR_MS));
  }

  /**
   * Posts the notice of the newest held mail that got none, carrying how many others had none, so held mail past an
   * hour's HELD_NOTICES_PER_HOUR reaches the owner's receipts in the hour after even when no held mail comes later to
   * carry the count. Posts nothing when a notice since has carried it, or when this hour's notices are used up: the
   * flood is still going, and this hour's first mail without a notice set the next flush. A count that a failed
   * notice gave back rides the next held mail's notice instead, so an API that keeps refusing is not asked every hour.
   * Public for the callback above and for tests. Returns what the notice came to, or null when none was posted.
   */
  async flushHeldNotices(now: number): Promise<MailDelivery | null> {
    const claimed = this.ctx.storage.transactionSync((): { readonly mailId: string; readonly unreported: number } | null => {
      if (this.#readState() === null) return null;
      const counted = this.#readHeldNotices(now);
      if (counted.unreported === 0 || counted.unreportedMail === null || counted.posted >= HELD_NOTICES_PER_HOUR) return null;
      const mail = this.#readMail(counted.unreportedMail);
      // Gone only when MAILBOX_KEPT newer mails pushed it out; the count still rides the next notice.
      if (mail === null || mail.delivery !== null) return null;
      this.#writeHeldNotices({ hour: counted.hour, posted: counted.posted + 1, unreported: 0, unreportedMail: null });
      return { mailId: mail.id, unreported: counted.unreported - 1 };
    });
    return claimed === null ? null : this.#deliverMail(claimed.mailId, 1, claimed.unreported);
  }

  // ---- Mail internals ----

  #mailDomain(): string | null {
    const domain = this.env.MAIL_DOMAIN;
    return domain === undefined || domain.trim() === "" ? null : domain.trim();
  }

  #mailAddress(name: string): string | null {
    const domain = this.#mailDomain();
    return domain === null ? null : agentAddress(name, domain);
  }

  /**
   * Whether this mail's sender has had HELD_PER_SENDER_PER_HOUR mails held for who they are in the last hour. Only mail
   * held for its sender is counted and refused: a known sender's mail is never refused, even when it is held for a
   * failing DMARC result (which a stranger forging that address could otherwise use up), the level or a Stop. Mail
   * that passed DMARC counts only the mail from its address that passed too, so a forger claiming a stranger's address
   * cannot spend that stranger's room; mail that did not pass proves no address, so it counts all of that address's.
   */
  #senderFlooding(incoming: IncomingMail, now: number): boolean {
    const passedOnly = incoming.dmarc === "pass" ? " AND dmarc = 'pass'" : "";
    const count = this.ctx.storage.sql
      .exec(
        `SELECT COUNT(*) AS count FROM mailbox WHERE held_reason = 'sender' AND from_address = ? AND received_at > ?${passedOnly}`,
        shownFrom(incoming),
        now - HOUR_MS,
      )
      .toArray()[0]?.["count"];
    if (typeof count !== "number") throw new Error("counting a sender's held mail returned no number");
    return count >= HELD_PER_SENDER_PER_HOUR;
  }

  /**
   * Whether a held mail's notice goes out, and how many held mails before it got none. At most HELD_NOTICES_PER_HOUR
   * go out per clock hour; past that the mail is kept for the owner and only counted, and the next notice that goes
   * out carries the count, or the next hour's flush does (flushHeldNotices). Called inside the transaction that keeps
   * the mail, so two mails cannot take the last notice.
   */
  #claimHeldNotice(id: string, now: number): MailReport {
    const counted = this.#readHeldNotices(now);
    if (counted.posted < HELD_NOTICES_PER_HOUR) {
      this.#writeHeldNotices({ hour: counted.hour, posted: counted.posted + 1, unreported: 0, unreportedMail: null });
      return { post: true, unreported: counted.unreported };
    }
    this.#writeHeldNotices({ ...counted, unreported: counted.unreported + 1, unreportedMail: id });
    // Only the first mail without a notice since the last notice sets the flush, so a flood sets one job an hour.
    return { post: false, flushHour: counted.unreportedMail === null ? counted.hour + 1 : null };
  }

  /** The held-notice count as of `now`'s clock hour: an hour after the one counted starts with no notice posted. */
  #readHeldNotices(now: number): HeldNoticeCount {
    const hour = Math.floor(now / HOUR_MS);
    const row = this.ctx.storage.sql
      .exec("SELECT hour, posted, unreported, unreported_mail FROM mail_held_notices WHERE id = 1")
      .toArray()[0];
    if (row === undefined) return { hour, posted: 0, unreported: 0, unreportedMail: null };
    const counted = parseHeldNoticeRow(row);
    // A clock that went back keeps the hour already counted, so it never frees notices early.
    return hour > counted.hour ? { ...counted, hour, posted: 0 } : counted;
  }

  #writeHeldNotices(count: HeldNoticeCount): void {
    this.#sql(
      `INSERT INTO mail_held_notices (id, hour, posted, unreported, unreported_mail) VALUES (1, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET hour = excluded.hour, posted = excluded.posted, unreported = excluded.unreported,
         unreported_mail = excluded.unreported_mail`,
      count.hour,
      count.posted,
      count.unreported,
      count.unreportedMail,
    );
  }

  /**
   * Sets the job that flushes the held-notice count at the start of `flushHour`, counted from `now`, the clock that
   * counted the hour. When it cannot be set, the count still rides the next held mail's notice.
   */
  async #setHeldNoticeFlush(flushHour: number, name: string, now: number): Promise<void> {
    const delaySeconds = Math.max(1, Math.ceil((flushHour * HOUR_MS - now) / 1000));
    try {
      await this.schedule(delaySeconds, HELD_FLUSH_CALLBACK, { hour: flushHour }, ONE_ATTEMPT);
    } catch (error) {
      logError("mail_held_flush_not_set", error, { name });
    }
  }

  /** A count a notice carried that never reached the API goes back, so the next notice still says it. */
  #returnUnreported(count: number): void {
    if (count === 0) return;
    this.#sql("UPDATE mail_held_notices SET unreported = unreported + ? WHERE id = 1", count);
  }

  /** Why a mail is held before the level is asked: its sender. Null when the sender is known and DMARC passed. */
  #senderHeldReason(incoming: IncomingMail): HeldReason | null {
    const from = incoming.fromAddress;
    if (from === null) return "sender";
    const listed = this.ctx.storage.sql.exec("SELECT 1 AS listed FROM mail_known_senders WHERE address = ?", from).toArray();
    if (listed.length === 0) return "sender";
    return incoming.dmarc === "pass" ? null : "dmarc";
  }

  #duplicateMail(incoming: IncomingMail): { readonly id: string; readonly state: MailState } | null {
    if (incoming.messageId === null) return null;
    const row = this.ctx.storage.sql
      .exec("SELECT id, state FROM mailbox WHERE message_id = ? AND from_address = ? LIMIT 1", incoming.messageId, shownFrom(incoming))
      .toArray()[0];
    if (row === undefined) return null;
    const { id, state } = row;
    if (typeof id !== "string" || !isMailState(state)) throw new Error("mailbox row has an unexpected shape");
    return { id, state };
  }

  #insertMail(id: string, incoming: IncomingMail, arrivedAs: "held" | "known", reason: HeldReason | null, now: number): void {
    this.#sql(
      `INSERT INTO mailbox (id, received_at, from_address, subject, excerpt, excerpt_truncated, message_id, thread_refs,
         dmarc, arrived_as, state, held_reason, size)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      now,
      shownFrom(incoming),
      incoming.subject,
      incoming.excerpt,
      incoming.excerptTruncated ? 1 : 0,
      incoming.messageId,
      incoming.threadRefs.join(" "),
      incoming.dmarc,
      arrivedAs,
      arrivedAs,
      reason,
      incoming.size,
    );
    // Mail not yet done from a known sender with DMARC passing is kept before any other (MAILBOX_KEPT says why), then
    // the newest of the rest. Held for the level or a Stop is only ever such mail (#senderHeldReason decides first);
    // held for DMARC is not, since anyone can claim a known address.
    this.#sql(
      `DELETE FROM mailbox WHERE id IN (
         SELECT id FROM mailbox
         ORDER BY (state = 'known' OR (state = 'held' AND held_reason IN ('level', 'stopped'))) DESC,
           received_at DESC, rowid DESC
         LIMIT -1 OFFSET ?)`,
      MAILBOX_KEPT,
    );
  }

  #readMail(id: string): MailRow | null {
    const row = this.ctx.storage.sql.exec(`SELECT ${MAIL_COLUMNS} FROM mailbox WHERE id = ?`, id).toArray()[0];
    return row === undefined ? null : parseMailRow(row);
  }

  #readKnownSenders(): string[] {
    return this.ctx.storage.sql
      .exec("SELECT address FROM mail_known_senders ORDER BY address")
      .toArray()
      .map((row) => {
        const address = row["address"];
        if (typeof address !== "string") throw new Error("mail_known_senders row has an unexpected shape");
        return address;
      });
  }

  /**
   * Reports one mail to the API: a known one as the brain's event, a held one as its receipt notice, carrying
   * `unreported` when held mail before it got no notice. A delivery that can work later gets one retry a minute on;
   * the retry of a known mail asks the guard again first, since it is a new wake (plan section 7).
   */
  async #deliverMail(id: string, attempt: 1 | 2, unreported: number): Promise<MailDelivery | null> {
    const row = this.#readMail(id);
    const state = this.#readState();
    if (row === null || state === null) {
      this.#returnUnreported(unreported);
      return null;
    }
    const receivedAt = new Date(row.receivedAt).toISOString();
    let delivery: Delivery;
    if (row.arrivedAs === "known") {
      if (attempt === 2) {
        const verdict = await this.guard("mail_in");
        if (!verdict.allowed) return this.#settleDelivery(id, state.name, "refused", attempt, verdict.reason);
      }
      delivery = await this.mailEvents.send({
        user_id: state.userId,
        name: state.name,
        kind: "mail",
        mail_id: id,
        from: row.from,
        subject: row.subject,
        excerpt: row.excerpt,
        received_at: receivedAt,
      });
    } else {
      delivery = await this.mailEvents.reportHeld({
        user_id: state.userId,
        name: state.name,
        mail_id: id,
        from: row.from,
        subject: row.subject,
        received_at: receivedAt,
        ...(unreported > 0 ? { unreported } : {}),
      });
    }
    if (delivery.ok) return this.#settleDelivery(id, state.name, "sent", attempt, null);
    const final: MailDelivery = delivery.refused ? "refused" : "failed";
    if (delivery.retryable && attempt === 1 && (await this.#setMailRetry(id, state.name, unreported))) {
      return this.#settleDelivery(id, state.name, "retrying", attempt, delivery.reason);
    }
    this.#returnUnreported(unreported);
    return this.#settleDelivery(id, state.name, final, attempt, delivery.reason);
  }

  #settleDelivery(id: string, name: string, outcome: MailDelivery, attempt: 1 | 2, reason: string | null): MailDelivery {
    this.#sql("UPDATE mailbox SET delivery = ? WHERE id = ?", outcome, id);
    const fields = { name, mail: mailTag(id), outcome, attempt };
    if (outcome === "sent") logInfo("mail_delivered", fields);
    else logWarning("mail_delivered", { ...fields, reason });
    return outcome;
  }

  async #setMailRetry(id: string, name: string, unreported: number): Promise<boolean> {
    try {
      await this.schedule(RETRY_DELAY_SECONDS, MAIL_RETRY_CALLBACK, { mailId: id, unreported }, ONE_ATTEMPT);
      return true;
    } catch (error) {
      logError("mail_retry_not_set", error, { name, mail: mailTag(id) });
      return false;
    }
  }

  #readSend(sendId: string): SendRow | null {
    const row = this.ctx.storage.sql
      .exec("SELECT send_id, caps_day, from_address, to_address, status, message_id FROM mail_sent WHERE send_id = ?", sendId)
      .toArray()[0];
    return row === undefined ? null : parseSendRow(row);
  }

  /** The answer to a send id seen before. Nothing is sent again, whatever the first try came to. */
  #earlierSendAnswer(earlier: SendRow): SendMailOutcome {
    if (earlier.status === "sending") return { ok: false, reason: "in_progress" };
    if (earlier.status === "failed") return { ok: false, reason: "send_failed", code: "already_failed" };
    if (earlier.status === "unknown" || earlier.messageId === null) return { ok: false, reason: "send_unknown" };
    const used = this.#usedOn(earlier.day, "mail_sent");
    const cap = DAILY_CAPS.mail_sent;
    return {
      ok: true,
      from: earlier.from,
      to: earlier.to,
      messageId: earlier.messageId,
      duplicate: true,
      day: earlier.day,
      used,
      cap,
      remaining: Math.max(0, cap - used),
    };
  }

  /** Hands a reserved send to the mail service and settles the row and the cap to what came of it. */
  async #sendReserved(request: SendRequest, reserved: ReservedSend, now: number): Promise<SendMailOutcome> {
    const outcome = await this.mailSender.send({
      from: reserved.from,
      to: request.to,
      subject: request.subject,
      text: request.text,
      headers: reserved.headers,
    });
    const fields = { name: reserved.name, send: mailTag(request.sendId) };
    if (outcome.ok) {
      this.#sql("UPDATE mail_sent SET status = 'sent', message_id = ? WHERE send_id = ?", outcome.messageId, request.sendId);
      logInfo("mail_sent", { ...fields, outcome: "sent" });
      return { ok: true, from: reserved.from, to: request.to, messageId: outcome.messageId, duplicate: false, ...reserved.usage };
    }
    if (outcome.definite) {
      // Nothing left, so the day's count goes back down by the one this send took.
      this.ctx.storage.transactionSync(() => {
        this.#adjustUsed(reserved.usage.day, "mail_sent", -1, now);
        this.#sql("UPDATE mail_sent SET status = 'failed', error_code = ? WHERE send_id = ?", outcome.code, request.sendId);
      });
      logError("mail_sent", outcome.cause ?? new Error(outcome.code), { ...fields, outcome: "failed", code: outcome.code });
      return { ok: false, reason: "send_failed", code: outcome.code };
    }
    this.#sql("UPDATE mail_sent SET status = 'unknown', error_code = ? WHERE send_id = ?", outcome.code, request.sendId);
    logError("mail_sent", outcome.cause ?? new Error(outcome.code), { ...fields, outcome: "unknown" });
    return { ok: false, reason: "send_unknown" };
  }

  // ---- Guard internals ----

  async #check(power: Power, options: GuardOptions): Promise<Check> {
    const state = this.#readState();
    const stored = decide(state, power);
    if (!stored.allowed && stored.reason === "off") await this.#syncDirectoryOffIfPending();
    if (state === null || options.recheck === false) return { result: stored };
    // Off, stopped and missing need no re-check. A stored level that is too low does: the owner may have proved more.
    if (!stored.allowed && stored.reason !== "level") return { result: stored };
    const reading = await this.levelSource.current(state.userId);
    if (reading.ok && this.#applyReading(reading.level)) await this.#afterSelfSwitchOff();
    return { result: decide(this.#readState(), power, reading), reading };
  }

  /** Stores a good reading. Returns true when it switched the agent off. */
  #applyReading(level: Level): boolean {
    return this.ctx.storage.transactionSync((): boolean => {
      const current = this.#readState();
      if (current === null || current.off || current.level === level) return false;
      this.#writeLevel(current, level, Date.now(), "recheck");
      if (level !== "off") return false;
      // The API did not send this off, so it has not marked the directory row; the body owes that write. Recorded in
      // the same transaction, so a crash before the write still leaves it owed.
      this.#sql("INSERT OR REPLACE INTO directory_off_pending (id, since) VALUES (1, ?)", Date.now());
      return true;
    });
  }

  /** An off the body learned itself, on a re-check: the computer goes without a save, and the directory row goes off. */
  async #afterSelfSwitchOff(): Promise<void> {
    await this.#disableComputer(false);
    await this.#syncDirectoryOffIfPending();
  }

  /**
   * Marks the directory row off when the body owes that write. The by-user read and the one-live-agent rule read the
   * directory, so until this runs they still see a live agent. A failure is retried by the next guard on this body.
   */
  async #syncDirectoryOffIfPending(): Promise<void> {
    const pending = this.ctx.storage.sql.exec("SELECT since FROM directory_off_pending WHERE id = 1").toArray()[0];
    const state = this.#readState();
    if (pending === undefined || state === null) return;
    try {
      await markOff(this.env.DIRECTORY, state.name, new Date().toISOString());
      this.#sql("DELETE FROM directory_off_pending WHERE id = 1");
      logInfo("directory_marked_off", { name: state.name, via: "recheck" });
    } catch (error) {
      logError("directory_mark_off_failed", error, { name: state.name });
    }
  }

  #writeLevel(current: BodyState, level: Level, now: number, via: "api" | "recheck"): void {
    if (level === "off") {
      this.#sql("UPDATE body_state SET level = 'off', off = 1, updated_at = ? WHERE id = 1", now);
      logInfo("agent_off", { name: current.name, via });
      return;
    }
    this.#sql("UPDATE body_state SET level = ?, updated_at = ? WHERE id = 1", level, now);
    if (current.level !== level) logInfo("agent_level", { name: current.name, from: current.level, to: level, via });
    // Plan 2.2 and D5: the open web needs facts. Below that the computer goes back to packages, so the next exec and
    // every request before it run under packages.
    if (level !== "facts") this.#lowerOpenModeBelowFacts(via);
  }

  // ---- Computer internals ----

  #computer(name: string): DurableObjectStub<AgentComputer> {
    return this.env.AGENT_COMPUTER.getByName(name);
  }

  /** Runs a command whose seconds are reserved, and settles the reservation to what it used. */
  async #runReserved(reservation: ReservedSeconds, input: ExecInput, cmdSha256: string): Promise<ExecOutcome> {
    let outcome;
    try {
      outcome = await this.#computer(reservation.name).exec({
        agent: reservation.name,
        cmd: input.cmd,
        timeoutSec: reservation.seconds,
        ...(input.streamId === undefined ? {} : { streamId: input.streamId }),
        ...(input.rawStdoutCapBytes === undefined ? {} : { rawStdoutCapBytes: input.rawStdoutCapBytes }),
      });
    } catch (error) {
      // The command may have run for its whole time limit, so the reservation stays charged (fail closed).
      this.#settleCommand(reservation, { status: "failed", chargedSeconds: reservation.seconds });
      throw new Error("the computer did not finish the command", { cause: error });
    }
    if (!outcome.ok) {
      // Refused before it started: nothing ran, nothing is charged.
      this.#settleCommand(reservation, { status: "refused", chargedSeconds: 0 });
      return this.#refuseComputer(EXEC_REFUSALS[outcome.error]);
    }
    const result = outcome.value;
    const chargedSeconds = secondsCharged(result.durationMs);
    this.#settleCommand(reservation, {
      status: "done",
      chargedSeconds,
      ms: result.durationMs,
      exitCode: result.exitCode,
      bytesOut: result.stdoutBytes + result.stderrBytes,
      sessionStartedAt: result.sessionStartedAt,
    });
    return { ok: true, result, timeoutSec: reservation.seconds, chargedSeconds, cmdSha256, mode: this.#readMode() };
  }

  /** Off destroys the computer and stops every later start. `strict` throws on failure, for routes the API resends. */
  async #disableComputer(strict: boolean): Promise<void> {
    const state = this.#readState();
    if (state === null) return;
    try {
      const report = await this.#computer(state.name).disable();
      if (report.destroyed) logInfo("computer_destroyed", { name: state.name, reason: "off", archiveKept: report.archiveKept });
    } catch (error) {
      if (strict) throw new Error("switching the computer off failed", { cause: error });
      logError("computer_disable_failed", error, { name: state.name });
    }
  }

  /**
   * After Stop now. The stopped flag already refuses every command and request, so a computer that does not answer
   * here costs nothing but its idle minutes before its own idle stop; the error is logged, not raised.
   */
  async #stopComputerAfterStopNow(): Promise<void> {
    const state = this.#readState();
    if (state === null) return;
    try {
      const report = await this.#computer(state.name).stop();
      logInfo("computer_stop_requested", { name: state.name, state: report.state });
    } catch (error) {
      logError("computer_stop_failed", error, { name: state.name });
    }
  }

  /**
   * The browser needs facts and an agent that is not stopped. Its own alarm closes it within a minute anyway; this closes
   * it now, since a session after a hand-off may hold the owner's sign-ins. A browser that does not answer is logged,
   * not raised: the alarm's guard check still closes it.
   */
  async #closeBrowser(reason: "stopped" | "level" | "off"): Promise<void> {
    const state = this.#readState();
    const browsers = this.env.AGENT_BROWSER;
    if (state === null || browsers === undefined) return;
    try {
      const outcome = await browsers.getByName(state.name).close({ agent: state.name });
      if (outcome.closed) logInfo("browser_closed", { name: state.name, reason });
    } catch (error) {
      logError("browser_close_failed", error, { name: state.name, reason });
    }
  }

  /** Every refusal of a computer call. An off one also repeats the computer's switch-off, one idempotent call. */
  async #refuseComputer(reason: ComputerRefusalReason): Promise<ComputerRefused> {
    if (reason === "off") await this.#disableComputer(false);
    return { ok: false, reason };
  }

  #readMode(): NetworkMode {
    const row = this.ctx.storage.sql.exec("SELECT mode FROM computer_settings WHERE id = 1").toArray()[0];
    const mode = row?.["mode"];
    return isNetworkMode(mode) ? mode : DEFAULT_NETWORK_MODE;
  }

  #writeMode(mode: NetworkMode, now: number): void {
    this.#sql(
      `INSERT INTO computer_settings (id, mode, updated_at) VALUES (1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at`,
      mode,
      now,
    );
  }

  /** The stored mode, except that open counts as packages whenever the stored level does not allow the open web. */
  #effectiveMode(state: BodyState): NetworkMode {
    const mode = this.#readMode();
    return mode === "open" && !decide(state, "open_web").allowed ? "packages" : mode;
  }

  /** Synchronous with no await, so nothing lands between the read and the write; also called inside transactions. */
  #lowerOpenModeBelowFacts(via: string): void {
    const state = this.#readState();
    if (state === null || state.level === "facts") return;
    this.#lowerOpenMode(state.name, via);
  }

  /** Open goes back to packages; off and packages stay. Synchronous, for the same reason as the caller's decision. */
  #lowerOpenMode(name: string, via: string): void {
    if (this.#readMode() !== "open") return;
    this.#writeMode("packages", Date.now());
    logInfo("computer_mode", { name, from: "open", to: "packages", via });
  }

  #reserveSeconds(timeoutSec: number, cmdSha256: string, now: number): Reservation {
    return this.ctx.storage.transactionSync((): Reservation => {
      const state = this.#readState();
      // Decided again inside the transaction: a Stop now or an off that landed while the command was hashed still wins.
      const verdict = decide(state, "computer_run");
      if (state === null || !verdict.allowed) return { ok: false, reason: verdict.allowed ? "missing" : verdict.reason };
      const day = utcDay(now);
      const cap = DAILY_CAPS.computer_seconds;
      const used = this.#usedOn(day, "computer_seconds");
      const remaining = Math.max(0, cap - used);
      if (remaining < 1) return { ok: false, reason: "cap", day, used, cap, remaining };
      const seconds = Math.min(timeoutSec, remaining);
      this.#adjustUsed(day, "computer_seconds", seconds, now);
      const row = this.ctx.storage.sql
        .exec(
          `INSERT INTO computer_commands (started_at, caps_day, cmd_sha256, reserved_seconds, status)
           VALUES (?, ?, ?, ?, 'running') RETURNING id`,
          now,
          day,
          cmdSha256,
          seconds,
        )
        .toArray()[0];
      const id = row?.["id"];
      if (typeof id !== "number") throw new Error("computer_commands insert returned no id");
      this.#sql("DELETE FROM computer_commands WHERE id <= ?", id - COMMANDS_KEPT);
      return { ok: true, id, name: state.name, day, seconds };
    });
  }

  /** Replaces the reservation with what the command really used, on the day it was reserved. */
  #settleCommand(reservation: ReservedSeconds, settlement: Settlement): void {
    this.ctx.storage.transactionSync(() => {
      const delta = settlement.chargedSeconds - reservation.seconds;
      if (delta !== 0) this.#adjustUsed(reservation.day, "computer_seconds", delta, Date.now());
      this.#sql(
        `UPDATE computer_commands
         SET status = ?, ms = ?, exit_code = ?, bytes_out = ?, charged_seconds = ?, session_started_at = ?
         WHERE id = ?`,
        settlement.status,
        settlement.ms ?? null,
        settlement.exitCode ?? null,
        settlement.bytesOut ?? null,
        settlement.chargedSeconds,
        settlement.sessionStartedAt ?? null,
        reservation.id,
      );
    });
  }

  /** The agent's own key for this host, for HTTPS only. None is stored yet: the consent screen that sets them comes later. */
  #storedKeyFor(url: URL): InjectedHeader | null {
    if (url.protocol !== "https:") return null;
    const row = this.ctx.storage.sql
      .exec("SELECT header, value FROM computer_keys WHERE host = ?", normalizeHost(url.hostname))
      .toArray()[0];
    if (row === undefined) return null;
    const { header, value } = row;
    if (typeof header !== "string" || typeof value !== "string") return null;
    if (!HEADER_NAME_PATTERN.test(header) || UNINJECTABLE_HEADERS.has(header.toLowerCase())) {
      // The header name only: the value is a key and is never logged.
      logWarning("computer_key_header_refused", { header });
      return null;
    }
    return { name: header, value };
  }

  // ---- Schedule internals ----

  /** The schedule's job in the SDK's queue. The payload names the schedule only: its task stays in this body's table. */
  #arm(id: string, when: ScheduleWhen): Promise<Schedule<unknown>> {
    const payload = { scheduleId: id };
    if (when.kind === "daily") {
      return this.schedule(cronFor(when.time), DUE_CALLBACK, payload, { ...ONE_ATTEMPT, idempotent: false });
    }
    return this.schedule(new Date(when.at), DUE_CALLBACK, payload, ONE_ATTEMPT);
  }

  /** When each schedule fires next, by schedule id: its own job or its pending retry, whichever comes first. */
  async #nextRuns(): Promise<Map<string, number>> {
    const next = new Map<string, number>();
    for (const job of await this.listSchedules()) {
      const scheduleId = scheduleIdOf(job);
      if (scheduleId === null) continue;
      const at = job.time * 1000;
      const known = next.get(scheduleId);
      if (known === undefined || at < known) next.set(scheduleId, at);
    }
    return next;
  }

  /** Cancels the SDK jobs (a schedule's own and its retry) of every schedule `which` picks. */
  async #cancelJobs(which: (scheduleId: string) => boolean): Promise<void> {
    for (const job of await this.listSchedules()) {
      const scheduleId = scheduleIdOf(job);
      if (scheduleId !== null && which(scheduleId)) await this.cancelSchedule(job.id);
    }
  }

  /**
   * A fire the guard refused. Nothing is sent. A one-time schedule stays, with no next run, so the owner sees why.
   * Below verified on the first try gets the one retry: the API answers visitor, not an error, when it cannot read the
   * owner's registry record (services/api/agent/power.py, level_of), so a database that is down for a few seconds at
   * the due time reads as an owner who is not verified. An owner who really is below verified is refused again then.
   */
  async #refuseRun(
    row: ScheduleRow,
    name: string,
    reason: Refusal,
    firedAtMs: number,
    attempt: 1 | 2,
  ): Promise<ScheduleOutcome> {
    if (reason === "off") {
      // Off is for good, so no schedule of this agent can ever run again: every one goes, with its jobs.
      this.#sql("DELETE FROM schedules");
      await this.#cancelJobs(() => true);
      logInfo("schedule_fired", { name, schedule: scheduleTag(row.id), outcome: "off" });
      return "off";
    }
    // "missing" cannot reach here, since the caller read the state; it would be recorded as a failure, never a run.
    let outcome: ScheduleOutcome = reason === "stopped" || reason === "level" ? reason : "failed";
    if (outcome === "level" && attempt === 1 && (await this.#setRetry(row.id, name, firedAtMs))) outcome = "retrying";
    this.#recordRun(row.id, outcome);
    logInfo("schedule_fired", { name, schedule: scheduleTag(row.id), outcome, attempt });
    return outcome;
  }

  /**
   * What a delivery came to. Sent: a one-time schedule is removed after its run, a daily one waits for its next. A
   * delivery that can work later gets its one retry; after the retry, or for a refusal, it is left as it ended.
   */
  async #settleRun(
    row: ScheduleRow,
    name: string,
    delivery: Delivery,
    firedAtMs: number,
    attempt: 1 | 2,
  ): Promise<ScheduleOutcome> {
    let outcome = runOutcome(delivery, attempt);
    // A schedule deleted while its event was on the way gets nothing recorded and no retry.
    if (this.#readSchedule(row.id) !== null) {
      // Without its retry the fire ends now, as it would have after one.
      if (outcome === "retrying" && !(await this.#setRetry(row.id, name, firedAtMs))) outcome = runOutcome(delivery, 2);
      if (outcome === "sent" && row.when.kind === "once") this.#sql("DELETE FROM schedules WHERE id = ?", row.id);
      else this.#recordRun(row.id, outcome);
    }
    const fields = { name, schedule: scheduleTag(row.id), outcome, attempt };
    if (delivery.ok) logInfo("schedule_fired", { ...fields, duplicate: delivery.duplicate });
    else logWarning("schedule_fired", { ...fields, reason: delivery.reason });
    return outcome;
  }

  /** The one retry of a fire, as its own job with the same due moment. False when it could not be set. */
  async #setRetry(scheduleId: string, name: string, firedAtMs: number): Promise<boolean> {
    try {
      await this.schedule(RETRY_DELAY_SECONDS, RETRY_CALLBACK, { scheduleId, firedAtMs }, ONE_ATTEMPT);
      return true;
    } catch (error) {
      logError("schedule_retry_not_set", error, { name, schedule: scheduleTag(scheduleId) });
      return false;
    }
  }

  #recordRun(id: string, outcome: ScheduleOutcome): void {
    this.#sql("UPDATE schedules SET last_run_at = ?, last_outcome = ? WHERE id = ?", Date.now(), outcome, id);
  }

  #readSchedule(id: string): ScheduleRow | null {
    const row = this.ctx.storage.sql.exec(`SELECT ${SCHEDULE_COLUMNS} FROM schedules WHERE id = ?`, id).toArray()[0];
    return row === undefined ? null : parseScheduleRow(row);
  }

  #scheduleCount(): number {
    const count = this.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM schedules").toArray()[0]?.["count"];
    if (typeof count !== "number") throw new Error("counting schedules returned no number");
    return count;
  }

  // ---- Workflow internals ----

  #readWorkflow(id: string): Workflow | null {
    const doc = this.ctx.storage.sql.exec("SELECT doc FROM workflows WHERE id = ?", id).toArray()[0]?.["doc"];
    if (doc === undefined) return null;
    if (typeof doc !== "string") throw new Error("workflows row has an unexpected shape");
    return readStoredWorkflow(doc);
  }

  #readWorkflows(): Workflow[] {
    return this.ctx.storage.sql
      .exec("SELECT doc FROM workflows ORDER BY created_at, id")
      .toArray()
      .map((row) => {
        const doc = row["doc"];
        if (typeof doc !== "string") throw new Error("workflows row has an unexpected shape");
        return readStoredWorkflow(doc);
      });
  }

  /** Replaces a workflow that exists; callers read it in the same transaction first, so a delete is never undone. */
  #writeWorkflow(workflow: Workflow): void {
    this.#sql("UPDATE workflows SET doc = ? WHERE id = ?", JSON.stringify(workflow), workflow.id);
  }

  #workflowCount(): number {
    const count = this.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM workflows").toArray()[0]?.["count"];
    if (typeof count !== "number") throw new Error("counting workflows returned no number");
    return count;
  }

  #workflowAnswer(id: string): WorkflowOutcome {
    const workflow = this.#readWorkflow(id);
    return workflow === null ? { ok: false, reason: "workflow_not_found" } : { ok: true, workflow };
  }

  #setNextRun(id: string, nextRunAt: number | null): void {
    this.ctx.storage.transactionSync(() => {
      const workflow = this.#readWorkflow(id);
      if (workflow !== null && workflow.nextRunAt !== nextRunAt) this.#writeWorkflow({ ...workflow, nextRunAt });
    });
  }

  /**
   * Records a run as started (a test also sets `testing`) and sends its event. A real run needs a live workflow; a
   * test any status but `testing` (src/workflows.ts, mayStartTest). Decided in the transaction that records it, so two
   * calls at once cannot both start a test.
   */
  async #launchRun(id: string, trigger: RunTrigger, input: WorkflowInput | null, firedAt: number): Promise<LaunchResult> {
    const runId = newRunId();
    const started = this.ctx.storage.transactionSync((): LaunchResult | Workflow => {
      const workflow = this.#readWorkflow(id);
      if (workflow === null) return { ok: false, reason: "workflow_not_found" };
      if (trigger === "test") {
        if (!mayStartTest(workflow, firedAt)) return { ok: false, reason: "testing" };
        const next = withTestStarted(workflow, runId, firedAt);
        this.#writeWorkflow(next);
        return next;
      }
      if (workflow.status !== "live") return { ok: false, reason: "not_live" };
      const next = withRun(workflow, { runId, at: firedAt, trigger, conversationId: null, outcome: "running", summary: "" });
      this.#writeWorkflow(next);
      return next;
    });
    if ("ok" in started) return started;
    // A test is not live, so nothing of it may fire meanwhile.
    if (trigger === "test") await this.#cancelWorkflowJobs(id, new Set([WORKFLOW_DUE_CALLBACK]));
    const state = this.#readState();
    if (state === null) return { ok: false, reason: "workflow_not_found" };
    await this.#deliverWorkflowEvent(workflowEvent(state.name, state.userId, started, runId, trigger, input, firedAt), 1);
    return { ok: true, runId };
  }

  /**
   * Sends a run's event. One that can work later gets one retry a minute on, as a schedule's does; one that cannot
   * ends the run as failed, and a test as failed_test. The run's input rides the retry job, since it exists nowhere
   * else in the body.
   */
  async #deliverWorkflowEvent(event: WorkflowEvent, attempt: 1 | 2): Promise<void> {
    const delivery = await this.workflowEvents.send(event);
    const fields = { name: event.agent, workflow: event.workflow_id, run: event.run_id, trigger: event.trigger, attempt };
    if (delivery.ok) {
      logInfo("workflow_event", { ...fields, outcome: "sent", duplicate: delivery.duplicate });
      return;
    }
    if (delivery.retryable && attempt === 1 && (await this.#setWorkflowRetry(event))) {
      logWarning("workflow_event", { ...fields, outcome: "retrying", reason: delivery.reason });
      return;
    }
    logWarning("workflow_event", { ...fields, outcome: "failed", reason: delivery.reason });
    this.#settleUndelivered(event.workflow_id, event.run_id, event.test);
  }

  async #setWorkflowRetry(event: WorkflowEvent): Promise<boolean> {
    const payload = { workflowId: event.workflow_id, runId: event.run_id, input: event.input, firedAt: event.fired_at };
    try {
      await this.schedule(RETRY_DELAY_SECONDS, WORKFLOW_RETRY_CALLBACK, payload, ONE_ATTEMPT);
      return true;
    } catch (error) {
      logError("workflow_retry_not_set", error, { workflow: event.workflow_id, run: event.run_id });
      return false;
    }
  }

  #settleUndelivered(id: string, runId: string, isTest: boolean): void {
    this.ctx.storage.transactionSync(() => {
      const workflow = this.#readWorkflow(id);
      if (workflow === null) return;
      this.#writeWorkflow(
        isTest ? withTestUndelivered(workflow, runId, UNDELIVERED_SUMMARY) : withRunOutcome(workflow, runId, "failed", UNDELIVERED_SUMMARY, null),
      );
    });
  }

  /** A run the guard refused, kept so the owner sees why. Returns its id. */
  #recordSkipped(id: string, trigger: RunTrigger, reason: "stopped" | "level", at: number): string {
    const runId = newRunId();
    this.ctx.storage.transactionSync(() => {
      const workflow = this.#readWorkflow(id);
      if (workflow === null) return;
      this.#writeWorkflow(withRun(workflow, { runId, at, trigger, conversationId: null, outcome: "skipped", summary: SKIPPED_SUMMARIES[reason] }));
    });
    logInfo("workflow_skipped", { workflow: id, trigger, reason });
    return runId;
  }

  /**
   * Mail from a sender a live mail workflow lists starts that workflow, beside the mail's own handling. Only mail
   * whose From address passed DMARC (Email Routing's own result): anyone can write any From, and a run is a wake the
   * owner pays for. Each start counts against the workflow's outside runs today. A failure here is logged and never
   * fails the mail, which is already kept.
   */
  async #fireMailWorkflows(incoming: IncomingMail, name: string, now: number): Promise<void> {
    const from = incoming.fromAddress;
    if (from === null || incoming.dmarc !== "pass") return;
    try {
      const day = utcDay(now);
      const ids = this.ctx.storage.transactionSync((): string[] => {
        const counted: string[] = [];
        for (const workflow of this.#readWorkflows()) {
          if (workflow.status !== "live" || workflow.trigger.kind !== "mail" || !workflow.trigger.from.includes(from)) continue;
          const raised = withOutsideRunCounted(workflow, day);
          if (raised === null) {
            logWarning("workflow_outside_cap", { name, workflow: workflow.id, trigger: "mail" });
            continue;
          }
          this.#writeWorkflow(raised);
          counted.push(workflow.id);
        }
        return counted;
      });
      if (ids.length === 0) return;
      const verdict = await this.guard("schedule_wake");
      if (!verdict.allowed && (verdict.reason === "off" || verdict.reason === "missing")) return;
      const input: WorkflowInput = { from, subject: incoming.subject, text: cutText(incoming.excerpt, MAX_MAIL_INPUT_CHARS) };
      for (const id of ids) {
        if (verdict.allowed) await this.#launchRun(id, "mail", input, now);
        else if (verdict.reason === "stopped" || verdict.reason === "level") this.#recordSkipped(id, "mail", verdict.reason, now);
      }
    } catch (error) {
      logError("workflow_mail_failed", error, { name });
    }
  }

  /**
   * Arms a live workflow's schedule trigger for its first time after `after`, replacing any job it had, and keeps that
   * time as its next run. Anything else is disarmed. Throws when the job cannot be set, so the caller can say so.
   */
  async #armWorkflow(id: string, after: number): Promise<void> {
    await this.#disarmWorkflow(id);
    const workflow = this.#readWorkflow(id);
    if (workflow === null) return;
    if (workflow.status !== "live" || workflow.trigger.kind !== "schedule") {
      this.#setNextRun(id, null);
      return;
    }
    const at = nextScheduleRun(workflow.trigger, after);
    if (at !== null) await this.schedule(new Date(at), WORKFLOW_DUE_CALLBACK, { workflowId: id, at }, ONE_ATTEMPT);
    this.#setNextRun(id, at);
  }

  async #disarmWorkflow(id: string): Promise<void> {
    await this.#cancelWorkflowJobs(id, new Set([WORKFLOW_DUE_CALLBACK]));
  }

  async #cancelWorkflowJobs(id: string, callbacks: ReadonlySet<string>): Promise<void> {
    for (const job of await this.listSchedules()) {
      if (callbacks.has(job.callback) && payloadField(job.payload, "workflowId") === id) await this.cancelSchedule(job.id);
    }
  }

  // ---- Caps internals ----

  /** Counts `amount` if it fits under today's cap; the caller has already decided the power. */
  #countWithinCap(kind: CapKind, amount: number, now: number): UsageResult {
    const day = utcDay(now);
    const used = this.#usedOn(day, kind);
    const cap = DAILY_CAPS[kind];
    if (used + amount > cap) return { ok: false, reason: "cap", day, used, cap, remaining: Math.max(0, cap - used) };
    this.#adjustUsed(day, kind, amount, now);
    return { ok: true, day, used: used + amount, cap, remaining: cap - used - amount };
  }

  /** Adds `delta` (negative to refund) to one day's use, never below zero. */
  #adjustUsed(day: string, kind: CapKind, delta: number, now: number): void {
    this.#sql(
      `INSERT INTO caps (day, kind, used) VALUES (?, ?, MAX(0, ?))
       ON CONFLICT (day, kind) DO UPDATE SET used = MAX(0, used + ?)`,
      day,
      kind,
      delta,
      delta,
    );
    this.#sql("DELETE FROM caps WHERE day < ?", utcDay(now - CAPS_KEPT_DAYS * DAY_MS));
  }

  #readState(): BodyState | null {
    const row = this.ctx.storage.sql
      .exec("SELECT name, user_id, level, stopped, off FROM body_state WHERE id = 1")
      .toArray()[0];
    return row === undefined ? null : parseState(row);
  }

  #usedOn(day: string, kind: CapKind): number {
    const row = this.ctx.storage.sql.exec("SELECT used FROM caps WHERE day = ? AND kind = ?", day, kind).toArray()[0];
    const used = row?.["used"];
    return typeof used === "number" ? used : 0;
  }

  #sql(query: string, ...bindings: SqlStorageValue[]): void {
    this.ctx.storage.sql.exec(query, ...bindings);
  }
}

function parseCommandRow(row: Record<string, SqlStorageValue>): CommandRecord {
  const { started_at: startedAt, cmd_sha256: cmdSha256, status } = row;
  if (typeof startedAt !== "number" || typeof cmdSha256 !== "string" || typeof status !== "string") {
    throw new Error("computer_commands row has an unexpected shape");
  }
  return {
    startedAt,
    ms: numberOrNull(row["ms"]),
    exitCode: numberOrNull(row["exit_code"]),
    cmdSha256,
    bytesOut: numberOrNull(row["bytes_out"]),
    chargedSeconds: numberOrNull(row["charged_seconds"]),
    sessionStartedAt: numberOrNull(row["session_started_at"]),
    status,
  };
}

const SCHEDULE_COLUMNS = "id, task, kind, once_at, daily_time, created_at, last_run_at, last_outcome";

/** A schedule as its row holds it; when it fires next is the SDK's to say. */
type ScheduleRow = Omit<OwnerSchedule, "nextRunAt">;

function parseScheduleRow(row: Record<string, SqlStorageValue>): ScheduleRow {
  const { id, task, kind, once_at: onceAt, daily_time: dailyTime, created_at: createdAt } = row;
  if (typeof id !== "string" || typeof task !== "string" || typeof createdAt !== "number") {
    throw new Error("schedules row has an unexpected shape");
  }
  let when: ScheduleWhen;
  if (kind === "once" && typeof onceAt === "number") when = { kind: "once", at: new Date(onceAt).toISOString() };
  else if (kind === "daily" && typeof dailyTime === "string") when = { kind: "daily", time: dailyTime };
  else throw new Error("schedules row has an unexpected shape");
  return {
    id,
    task,
    when,
    createdAt,
    lastRunAt: numberOrNull(row["last_run_at"]),
    lastOutcome: parseOutcome(row["last_outcome"]),
  };
}

/** The start of a schedule's id, for logs: enough to find its row, and never its task. */
function scheduleTag(id: string): string {
  return id.slice(0, 8);
}

function runOutcome(delivery: Delivery, attempt: 1 | 2): ScheduleOutcome {
  if (delivery.ok) return "sent";
  if (delivery.retryable && attempt === 1) return "retrying";
  return delivery.refused ? "level" : "failed";
}

/** The schedule a job of an owner's schedule fires, or null for any other job of the SDK. */
function scheduleIdOf(job: Schedule<unknown>): string | null {
  return SCHEDULE_CALLBACKS.has(job.callback) ? payloadScheduleId(job.payload) : null;
}

function payloadField(payload: unknown, key: string): unknown {
  if (typeof payload !== "object" || payload === null) return undefined;
  return Object.hasOwn(payload, key) ? Reflect.get(payload, key) : undefined;
}

function payloadScheduleId(payload: unknown): string | null {
  const id = payloadField(payload, "scheduleId");
  return typeof id === "string" ? id : null;
}

/** The event of one run, built from the workflow as it is now (spec section 2; field names are the contract). */
function workflowEvent(
  agent: string,
  userId: string,
  workflow: Workflow,
  runId: string,
  trigger: RunTrigger,
  input: WorkflowInput | null,
  firedAt: number,
): WorkflowEvent {
  return {
    kind: "workflow",
    agent,
    user_id: userId,
    workflow_id: workflow.id,
    version: workflow.version,
    run_id: runId,
    trigger,
    test: trigger === "test",
    name: workflow.name,
    steps: workflow.steps,
    input,
    fired_at: firedAt,
  };
}

function workflowInputOf(value: unknown): WorkflowInput | null | undefined {
  if (value === null) return null;
  const from = payloadField(value, "from");
  const subject = payloadField(value, "subject");
  const text = payloadField(value, "text");
  if (typeof from === "string" && typeof subject === "string" && typeof text === "string") return { from, subject, text };
  const body = payloadField(value, "body");
  return typeof body === "string" ? { body } : undefined;
}

function workflowRetryPayload(
  payload: unknown,
): { readonly workflowId: string; readonly runId: string; readonly input: WorkflowInput | null; readonly firedAt: number } | null {
  const workflowId = payloadField(payload, "workflowId");
  const runId = payloadField(payload, "runId");
  const firedAt = payloadField(payload, "firedAt");
  const input = workflowInputOf(payloadField(payload, "input"));
  if (typeof workflowId !== "string" || typeof runId !== "string" || input === undefined) return null;
  if (typeof firedAt !== "number" || !Number.isSafeInteger(firedAt)) return null;
  return { workflowId, runId, input, firedAt };
}

function retryPayload(payload: unknown): { readonly scheduleId: string; readonly firedAtMs: number } | null {
  const scheduleId = payloadScheduleId(payload);
  const firedAtMs = payloadField(payload, "firedAtMs");
  if (scheduleId === null || typeof firedAtMs !== "number" || !Number.isSafeInteger(firedAtMs)) return null;
  return { scheduleId, firedAtMs };
}

// ---- Mail rows ----

function parseHeldNoticeRow(row: Record<string, SqlStorageValue>): HeldNoticeCount {
  const { hour, posted, unreported, unreported_mail: unreportedMail } = row;
  if (
    typeof hour !== "number" ||
    typeof posted !== "number" ||
    typeof unreported !== "number" ||
    (unreportedMail !== null && typeof unreportedMail !== "string")
  ) {
    throw new Error("mail_held_notices row has an unexpected shape");
  }
  return { hour, posted, unreported, unreportedMail };
}

const MAIL_COLUMNS =
  "id, received_at, from_address, subject, excerpt, excerpt_truncated, message_id, thread_refs, dmarc, arrived_as, state, " +
  "held_reason, delivery";

/** A mailbox row: what the owner is shown, and the threading the body alone uses. */
interface MailRow extends MailRecord {
  readonly messageId: string | null;
  readonly threadRefs: readonly string[];
}

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function isMailState(value: unknown): value is MailState {
  return isOneOf(MAIL_STATES, value);
}

function parseMailRow(row: Record<string, SqlStorageValue>): MailRow {
  const { id, received_at: receivedAt, from_address: from, subject, excerpt, thread_refs: refs } = row;
  const { dmarc, arrived_as: arrivedAs, state, held_reason: heldReason, delivery, message_id: messageId } = row;
  if (
    typeof id !== "string" ||
    typeof receivedAt !== "number" ||
    typeof from !== "string" ||
    typeof subject !== "string" ||
    typeof excerpt !== "string" ||
    typeof refs !== "string" ||
    !isOneOf(DMARC_RESULTS, dmarc) ||
    (arrivedAs !== "held" && arrivedAs !== "known") ||
    !isMailState(state) ||
    (heldReason !== null && !isOneOf(HELD_REASONS, heldReason)) ||
    (delivery !== null && !isOneOf(DELIVERIES, delivery)) ||
    (messageId !== null && typeof messageId !== "string")
  ) {
    throw new Error("mailbox row has an unexpected shape");
  }
  return {
    id,
    receivedAt,
    from,
    subject,
    excerpt,
    excerptTruncated: row["excerpt_truncated"] === 1,
    dmarc,
    arrivedAs,
    state,
    heldReason,
    delivery,
    messageId,
    threadRefs: refs === "" ? [] : refs.split(" "),
  };
}

/** A row as it leaves the body: the threading stays inside. */
function publicMail(row: MailRow): MailRecord {
  const { messageId: _messageId, threadRefs: _threadRefs, ...record } = row;
  return record;
}

/** What the owner is shown as the sender: the From address, else the envelope sender, else nothing. */
function shownFrom(incoming: IncomingMail): string {
  return incoming.fromAddress ?? incoming.envelopeFrom ?? "";
}

/** The start of a mail's or a send's id, for logs: enough to find its row, and never its sender or subject. */
function mailTag(id: string): string {
  return id.slice(0, 8);
}

interface ReservedSend {
  readonly reserved: true;
  readonly name: string;
  readonly from: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly usage: { readonly day: string } & CapUsage;
}

interface SendRow {
  readonly day: string;
  readonly from: string;
  readonly to: string;
  readonly status: "sending" | "sent" | "failed" | "unknown";
  readonly messageId: string | null;
}

const SEND_STATUSES = ["sending", "sent", "failed", "unknown"] as const;

function parseSendRow(row: Record<string, SqlStorageValue>): SendRow {
  const { caps_day: day, from_address: from, to_address: to, status, message_id: messageId } = row;
  if (
    typeof day !== "string" ||
    typeof from !== "string" ||
    typeof to !== "string" ||
    !isOneOf(SEND_STATUSES, status) ||
    (messageId !== null && typeof messageId !== "string")
  ) {
    throw new Error("mail_sent row has an unexpected shape");
  }
  return { day, from, to, status, messageId };
}
