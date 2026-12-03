import { Agent, type Connection } from "agents";
import { CAP_POWER, DAILY_CAPS, secondsUntilNextUtcDay, utcDay, type CapKind } from "./caps";
import type { AgentComputer, ComputerRefusalCode, ExecResult, SaveTiming, StatusReport, StopReport } from "./computer";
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
import { DEFAULT_NETWORK_MODE, decideOutbound, isNetworkMode, normalizeHost, type NetworkMode } from "./network";
import type { InjectedHeader, OutboundAdmission, OutboundSummary } from "./outbound";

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
];

/* Usage rows older than this are deleted on the next write; caps only ever read today's row. */
const CAPS_KEPT_DAYS = 31;
const DAY_MS = 86_400_000;
/* Command rows kept per body; the sessions route reads at most SESSIONS_MAX_LIMIT of them. */
const COMMANDS_KEPT = 200;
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

export interface ExecInput {
  readonly cmd: string;
  readonly timeoutSec: number;
}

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
  /** Commands reserved and not yet settled. Memory only: a body that restarts has none, since their calls died with it. */
  #commandsInFlight = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    migrate(ctx.storage);
    this.levelSource = new HttpLevelSource({ api: env.API, apiKey: env.API_KEY });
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
    if (result.ok && stopped) await this.#stopComputerAfterStopNow();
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
      return await this.#runReserved(reservation, input.cmd, cmdSha256);
    } finally {
      this.#commandsInFlight -= 1;
    }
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
  async #runReserved(reservation: ReservedSeconds, cmd: string, cmdSha256: string): Promise<ExecOutcome> {
    let outcome;
    try {
      outcome = await this.#computer(reservation.name).exec({ agent: reservation.name, cmd, timeoutSec: reservation.seconds });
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
