import { DirectoryBackup, SandboxBackupError, type DirectoryBackupRecord } from "@cloudflare/sandbox";
import { getAgentByName } from "agents";
import { DurableObject } from "cloudflare:workers";
import type { AgentBody, AwakeCharge } from "./body";
import type { Env } from "./env";
import { logError, logInfo, logWarning } from "./log";
import { isWellFormedName } from "./names";
import type { OutboundProps } from "./outbound";
import { LiveOutput, captureStream, settleWithin, type OutputRead, type StreamCapture } from "./output";

/*
 * One Linux computer per agent: plan section 4.4, ported from services/agents-s0/src/computer.ts, where every part
 * below was measured on Cloudflare (services/agents-s0/RESULTS.md). What changed for S2: the network mode lives in the
 * body and is read per request by the Outbound handler; off destroys the container without a save and nothing starts
 * it again; a stop is finished by the alarm; the alarm charges the body for the time the container is up with no
 * command running, and stops it once the day's computer seconds are used up; and the container is reached through
 * `machine`, so tests can stand in for it.
 */

const WORKSPACE_DIR = "/workspace";
// The R2 bucket binding DirectoryBackupGateway writes to; it must match `WORKSPACES` in wrangler.jsonc and Env.
const BACKUP_BINDING = "WORKSPACES";

// Numbers from Cloudflare's "Save a sandbox automatically" recipe. The inactivity timeout is longer than the check
// interval, so the instance lives between checks, and it still stops the instance (keeping the last save) if the
// checks ever stop.
const CHECK_INTERVAL_MS = 60_000;
const CHECKPOINT_INTERVAL_MS = 15 * 60_000;
const INACTIVITY_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_IDLE_LIMIT_MS = 10 * 60_000;
// Below one check interval an idle limit cannot be observed; the 6 h ceiling stops a typo from keeping a computer up
// all day.
const MIN_IDLE_LIMIT_MS = CHECK_INTERVAL_MS;
const MAX_IDLE_LIMIT_MS = 6 * 60 * 60_000;
// An awake span whose end nobody saw (the container stopped while this object was gone, or crashed) counts for at most
// this long: every check renews the inactivity timeout, so a container no check renews stops within it.
const UNSEEN_SPAN_LIMIT_MS = INACTIVITY_TIMEOUT_MS;

// A stop waits for running commands by polling; they end within their time limit plus KILL_AFTER_SEC after the
// SIGTERM the stop sends, so a short poll finishes the stop soon after.
const STOP_POLL_MS = 1_000;
// A stop whose save fails tries again this many times, then destroys without it: the owner asked for the computer to
// stop, and a storage outage must not keep it running.
const STOP_SAVE_ATTEMPTS = 3;
const STOP_SAVE_RETRY_MS = 10_000;

// Plan 4.4 and D4: 1/2 vCPU, 4 GiB, 8 GB disk. restore() needs room for the old and the new copy of /workspace at
// once, so a 500 MB workspace needs well over 1 GB free.
const INSTANCE_TYPE = "standard-1";

// Plan 4.4: 120 s by default, 300 s at most.
export const DEFAULT_TIMEOUT_SEC = 120;
export const MAX_TIMEOUT_SEC = 300;
const KILL_AFTER_SEC = 5;
// timeout(1) ends the command and its process group; this backstop covers a process that left the group (setsid) and
// keeps the pipes open, which would otherwise hold the request forever.
const EXEC_DEADLINE_SLACK_MS = 30_000;
const STREAM_DRAIN_GRACE_MS = 2_000;
export const OUTPUT_CAP_BYTES = 64 * 1024;
/*
 * The most stdout bytes a raw capture may keep. The bytes travel back to the body over RPC in one answer, which must
 * stay well inside the Workers RPC message limit (32 MiB), so a market file is capped below this (src/market.ts).
 */
export const MAX_RAW_STDOUT_BYTES = 24 * 1024 * 1024;
// Plan 4.4: two commands at once per computer.
export const MAX_RUNNING_COMMANDS = 2;
const SIGKILL = 9;
const SIGTERM = 15;
// GNU timeout exits 124 after SIGTERM and 137 after the --kill-after SIGKILL (containers/guides/execute-commands, "Stop
// the processes a command starts"); measured in services/agents-s0/RESULTS.md row 8.
const TIMEOUT_EXIT_CODES: ReadonlySet<number> = new Set([124, 137]);
const HISTORY_LIMIT = 20;
/* Live output kept per stream (spec section 2): 64 KB, dropped 2 minutes after its command ends. */
export const STREAM_CAP_CHARS = 64 * 1024;
export const STREAM_KEPT_MS = 2 * 60_000;
/*
 * Streams kept at once. At most MAX_RUNNING_COMMANDS run at a time, so this many are mostly ended ones waiting out their
 * two minutes; past it the oldest ended goes first, which bounds the memory at this many times the cap.
 */
const MAX_STREAMS = 16;

const CA_PATH = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const SYSTEM_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";

// exec() passes only PATH from the container's startup environment. Node keeps its own CA list, so it needs
// NODE_EXTRA_CA_CERTS; pip and requests read their own bundle variables; curl and git use the system bundle that
// container/entrypoint.sh updated.
const EXEC_ENV: Readonly<Record<string, string>> = {
  HOME: "/root",
  LANG: "C.UTF-8",
  NODE_EXTRA_CA_CERTS: CA_PATH,
  SSL_CERT_FILE: SYSTEM_CA_BUNDLE,
  REQUESTS_CA_BUNDLE: SYSTEM_CA_BUNDLE,
  PIP_CERT: SYSTEM_CA_BUNDLE,
  GIT_TERMINAL_PROMPT: "0",
};

// Waits up to 15 s for container/entrypoint.sh to finish, then prints whether it trusted the CA.
const READY_SCRIPT =
  'for _ in $(seq 1 150); do if [ -f /run/computer-ready ]; then exec cat /run/computer-ca; fi; sleep 0.1; done; echo "entrypoint did not finish" >&2; exit 1';

// Times (lastActivity, savedAt) decide how long ago; counters (commandCount, savedCommandCount) decide whether
// /workspace changed. The Workers clock moves only on I/O, so two timestamps can be equal across a real change, while
// a counter cannot.
//
// idleSince and idleMsOwed are the awake time no command pays for: the body charges each command its own run time, so
// the computer charges the rest (start and restore, saves, idle minutes, and anything a command left running in the
// background). idleSince is when the open span began; there is none while a command runs or the container is down.
// Both are read and written through ctx.storage.kv, which is synchronous, so a command's launch or end can never land
// between a read and its write.
const KEY = {
  agent: "agent",
  backup: "backup",
  lastActivity: "lastActivity",
  savedAt: "savedAt",
  commandCount: "commandCount",
  savedCommandCount: "savedCommandCount",
  timings: "timings",
  booting: "booting",
  off: "off",
  stopRequested: "stopRequested",
  stopSaveFailures: "stopSaveFailures",
  idleSince: "idleSince",
  idleMsOwed: "idleMsOwed",
} as const;

export type CaStatus = "installed" | "missing";

interface CollectOptions {
  readonly timeoutSec: number;
  readonly startedAt: number;
  readonly live: LiveOutput | null;
  readonly rawStdoutCapBytes: number | null;
}
export type SaveReason = "manual" | "idle" | "checkpoint" | "stop";
export type StopReason = "idle" | "stop" | "stop-unsaved" | "off" | "start-failed" | "boot-interrupted";

export interface StartTiming {
  readonly at: number;
  /** From start() until a command ran and the entrypoint had finished. */
  readonly coldStartMs: number;
  readonly restoreMs: number | null;
  /** Size of the stored archive that was restored. */
  readonly restoreBytes: number | null;
  readonly ca: CaStatus;
  readonly totalMs: number;
}

export interface SaveTiming {
  readonly at: number;
  readonly ms: number;
  /** Size of the stored archive (tar + zstd). */
  readonly bytes: number;
  readonly reason: SaveReason;
  readonly backupId: string;
}

export type TimingEvent =
  | ({ readonly kind: "start" } & StartTiming)
  | ({ readonly kind: "save" } & SaveTiming)
  | { readonly kind: "stop"; readonly at: number; readonly reason: StopReason };

export interface Timings {
  readonly lastStart: StartTiming | null;
  readonly lastSave: SaveTiming | null;
  readonly history: readonly TimingEvent[];
}

export interface ExecRequest {
  /** The agent's name. The computer keeps it to tell the Outbound handler whose body to ask. */
  readonly agent: string;
  readonly cmd: string;
  readonly timeoutSec: number;
  /** Keep the output as it comes under this id, for the output route. Checked by the route (8-64 of [A-Za-z0-9_-]). */
  readonly streamId?: string;
  /**
   * Keep up to this many bytes of stdout exactly as they come, in `stdoutRaw`, instead of as text: for a file copied
   * out of /workspace (the market's digital items). Set by the body only, never from a route.
   */
  readonly rawStdoutCapBytes?: number;
}

export interface ExecResult {
  /** null when the backstop deadline passed before the process reported an exit. */
  readonly exitCode: number | null;
  readonly timeLimitHit: boolean;
  readonly deadlineExceeded: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  /** stdout as bytes when `rawStdoutCapBytes` was asked for (then `stdout` is empty); null otherwise. */
  readonly stdoutRaw: Uint8Array | null;
  readonly outputError: string | null;
  readonly durationMs: number;
  /** When the container this command ran in was started: commands with the same value ran in one session. */
  readonly sessionStartedAt: number | null;
}

export interface StatusReport {
  readonly running: boolean;
  readonly ready: boolean;
  /** A stop was asked for and is waiting for commands to end or for its save. */
  readonly stopping: boolean;
  /** Switched off for good: destroyed without a save and never started again. */
  readonly off: boolean;
  readonly runningCommands: number;
  readonly idleLimitMs: number;
  readonly lastActivity: number | null;
  readonly savedAt: number | null;
  /** A command ran after the last save or restore. */
  readonly hasUnsavedCommands: boolean;
  readonly backup: { readonly id: string; readonly size: number; readonly sha256: string } | null;
  readonly lastStart: StartTiming | null;
  readonly lastSave: SaveTiming | null;
}

export interface StopReport {
  readonly state: "stopping" | "not_running" | "off";
}

export interface DisableReport {
  readonly destroyed: boolean;
  /** The last archive stays in R2. It is never restored while the agent is off, and off is for good. */
  readonly archiveKept: boolean;
}

export type ComputerRefusalCode = "off" | "stopping" | "busy" | "not_running" | "command_running" | "start_failed" | "no_container";

export type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ComputerRefusalCode };

/** The parts of the Containers runtime the computer drives. */
export type ComputerContainer = Pick<Container, "running" | "images" | "start" | "destroy" | "exec" | "setInactivityTimeout">;
export type WorkspaceBackups = Pick<DirectoryBackup, "intercept" | "backup" | "restore" | "delete">;

export interface ComputerMachine {
  readonly container: ComputerContainer;
  readonly backups: WorkspaceBackups;
  /**
   * Sends every HTTPS request from the container to the Outbound handler. Registered before start(): the CA file the
   * entrypoint trusts exists only if an HTTPS intercept is registered first (containers/configuration/outbound-traffic,
   * "HTTPS traffic").
   */
  interceptHttps(props: OutboundProps): Promise<void>;
  /** Sends every plain-HTTP request to the handler. Registered after `backups.intercept()`, whose route must come first. */
  interceptHttp(props: OutboundProps): Promise<void>;
}

const EMPTY_TIMINGS: Timings = { lastStart: null, lastSave: null, history: [] };

function ok<T>(value: T): Outcome<T> {
  return { ok: true, value };
}

function refused<T>(error: ComputerRefusalCode): Outcome<T> {
  return { ok: false, error };
}

/** Thrown where the computer would start while it is off. */
class ComputerOffError extends Error {
  constructor() {
    super("the computer is off for good");
    this.name = "ComputerOffError";
  }
}

export function describeComputerError(error: unknown): string {
  if (SandboxBackupError.is(error)) {
    return `SandboxBackupError ${error.code} (${error.operation} ${error.path}): ${error.detail}`;
  }
  return error instanceof Error ? `${error.name}: ${error.message}` : `non-error thrown (${typeof error})`;
}

function parseIdleLimit(raw: string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_IDLE_LIMIT_MS;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < MIN_IDLE_LIMIT_MS || value > MAX_IDLE_LIMIT_MS) {
    throw new Error(`IDLE_LIMIT_MS must be an integer from ${MIN_IDLE_LIMIT_MS} to ${MAX_IDLE_LIMIT_MS}`);
  }
  return value;
}

function decodeText(buffer: ArrayBuffer): string {
  return new TextDecoder().decode(buffer).trim();
}

function containerMachine(ctx: DurableObjectState): ComputerMachine | null {
  const container = ctx.container;
  if (container === undefined) return null;
  // One prefix per object keeps an agent's archives together for inspection and teardown. Isolation does not depend
  // on it: restore() reads only the record this object stored.
  const backups = new DirectoryBackup(container, ctx.exports.DirectoryBackupGateway, {
    binding: BACKUP_BINDING,
    prefix: `workspaces/${ctx.id.toString()}/`,
  });
  return {
    container,
    backups,
    interceptHttps: (props) => container.interceptOutboundHttps("*", ctx.exports.Outbound({ props })),
    interceptHttp: (props) => container.interceptAllOutboundHttp(ctx.exports.Outbound({ props })),
  };
}

/**
 * One Linux computer per agent, addressed by the agent's name and reached only through that agent's body
 * (AgentBody), which owns the guard. The object owns the container's whole life: start, commands, idle stop, and the
 * /workspace backup in R2. It decides nothing about levels, modes or caps: it tells the body how long it was up, and
 * stops when the body says the day's computer seconds are used up.
 *
 * State transitions: stopped -> booting (setup in flight) -> ready -> stopping -> stopped; any state -> off, which is
 * final. A save may run only while ready and no command runs; a command waits for a running save.
 */
export class AgentComputer extends DurableObject<Env> {
  /**
   * The container and its backups. Null where no container is configured: the tests run with
   * `dev.enable_containers: false` and put a fake here (test/fake-container.ts).
   */
  machine: ComputerMachine | null;
  readonly #idleLimitMs: number;

  /** Requests holding the computer up: commands. Memory only (recipe: a request in progress keeps the object in memory). */
  #busy = 0;
  #runningCommands = 0;
  /** Commands launched in the container and not yet ended; while there is one, no awake span is open (KEY.idleSince). */
  #launchedCommands = 0;
  /** Counts exec requests, so the idle alarm can tell whether one arrived during its save. */
  #requestCount = 0;
  /** Memory copy of the stored off flag, set before disable() awaits anything, so a boot in flight sees it at once. */
  #isOff = false;
  readonly #processes = new Set<ExecProcess>();
  /** Live output by stream id. Memory only: the API reads it while the exec call waits, and a restart ends both. */
  readonly #streams = new Map<string, LiveOutput>();

  #setup: Promise<StartTiming | null> | null = null;
  #setupInFlight = false;
  #saveRun: Promise<SaveTiming> | null = null;
  #saveSettled: Promise<void> | null = null;
  #stopRun: Promise<void> | null = null;
  #stopSettled: Promise<void> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#idleLimitMs = parseIdleLimit(env.IDLE_LIMIT_MS);
    this.machine = containerMachine(ctx);
    const machine = this.machine;
    if (machine !== null && machine.container.running) {
      this.#setup = Promise.resolve(null);
      void ctx.blockConcurrencyWhile(() => this.#recoverAfterRestart(machine));
    }
  }

  // ---- RPC methods (called by AgentBody only) ----

  /** Runs one command; with a stream id, its output is kept as it comes until STREAM_KEPT_MS after it ends. */
  async exec(request: ExecRequest): Promise<Outcome<ExecResult>> {
    const live = request.streamId === undefined ? null : this.#openStream(request.streamId, Date.now());
    try {
      return await this.#exec(request, live);
    } finally {
      live?.end(Date.now());
    }
  }

  /** The output of a stream from `from`. An id not seen (yet, or any more) reads as empty and not done. */
  output(streamId: string, from: number, now: number = Date.now()): OutputRead {
    this.#pruneStreams(now);
    const live = this.#streams.get(streamId);
    return live === undefined ? { text: "", next: Math.max(0, from), done: false } : live.read(from);
  }

  #openStream(streamId: string, now: number): LiveOutput {
    this.#pruneStreams(now);
    const live = new LiveOutput(STREAM_CAP_CHARS);
    // Deleted first so a reused id counts as the newest for the oldest-first trim below.
    this.#streams.delete(streamId);
    this.#streams.set(streamId, live);
    for (const [id, stream] of this.#streams) {
      if (this.#streams.size <= MAX_STREAMS) break;
      if (stream.endedAt !== null) this.#streams.delete(id);
    }
    return live;
  }

  #pruneStreams(now: number): void {
    for (const [id, stream] of this.#streams) {
      if (stream.endedAt !== null && now - stream.endedAt > STREAM_KEPT_MS) this.#streams.delete(id);
    }
  }

  async #exec(request: ExecRequest, live: LiveOutput | null): Promise<Outcome<ExecResult>> {
    const machine = this.machine;
    if (machine === null) return refused("no_container");
    if (this.#isOff || (await this.#isOffStored())) return refused("off");
    if (await this.#isStopRequested()) {
      if (machine.container.running || this.#setupInFlight) return refused("stopping");
      // The container the stop was for is gone, so the stop is done. A flag left behind (its alarm deleted, or this
      // object gone between the two writes) must not refuse every later command.
      await this.#clearStop();
    }
    await this.#rememberAgent(request.agent);
    // No await from this check to the increment: two requests can never both see room for one more.
    if (this.#runningCommands >= MAX_RUNNING_COMMANDS) return refused("busy");
    this.#runningCommands++;
    this.#requestCount++;
    this.#busy++;
    try {
      const started = await this.#startForCommand(machine);
      if (started !== null) return refused(started);
      // A command must not write into /workspace while DirectoryBackup reads it.
      if (this.#saveSettled !== null) await this.#saveSettled;
      await machine.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
      // Checked again: a stop or an off can land during the awaits since #startForCommand, the save above for seconds.
      // A stop that lands after this check is caught by #runCommand once the process is registered.
      if (this.#isOff || (await this.#isOffStored())) return refused("off");
      if (await this.#isStopRequested()) return refused("stopping");
      // Counted before it runs: if this object dies mid-command, its writes still count as unsaved.
      const commandCount = await this.#readNumber(KEY.commandCount);
      await this.ctx.storage.put({ [KEY.lastActivity]: Date.now(), [KEY.commandCount]: commandCount + 1 });
      const sessionStartedAt = (await this.#readTimings()).lastStart?.at ?? null;
      return ok({ ...(await this.#runCommand(machine, request, live)), sessionStartedAt });
    } finally {
      this.#runningCommands--;
      this.#busy--;
      await this.ctx.storage.put(KEY.lastActivity, Date.now());
      // The last command of a stopping computer hands the stop to the alarm at once.
      if (this.#runningCommands === 0 && (await this.#isStopRequested())) await this.ctx.storage.setAlarm(Date.now());
    }
  }

  async save(): Promise<Outcome<SaveTiming>> {
    const machine = this.machine;
    if (machine === null) return refused("no_container");
    if (this.#isOff || (await this.#isOffStored())) return refused("off");
    if (!this.#isReady(machine)) return refused("not_running");
    if (this.#busy > 0) return refused("command_running");
    return ok(await this.#saveWorkspace(machine, "manual"));
  }

  /**
   * Stop now, or sleep now: no new command starts, running ones get SIGTERM (their time limit's SIGKILL follows
   * KILL_AFTER_SEC later), and the alarm saves /workspace and destroys the container once they have ended. It does not
   * start again until the next exec.
   */
  async stop(): Promise<StopReport> {
    if (this.#isOff || (await this.#isOffStored())) return { state: "off" };
    const machine = this.machine;
    if (machine === null || (!machine.container.running && !this.#setupInFlight)) {
      await this.#clearStop();
      return { state: "not_running" };
    }
    await this.ctx.storage.put(KEY.stopRequested, true);
    this.#signalCommands(SIGTERM);
    await this.ctx.storage.setAlarm(Date.now());
    return { state: "stopping" };
  }

  /**
   * Off for good (revoke): destroys the container without a save and refuses every later start. The archive stays in
   * R2 and is never restored, since nothing starts this computer again.
   */
  async disable(): Promise<DisableReport> {
    this.#isOff = true;
    await this.ctx.storage.put(KEY.off, true);
    const machine = this.machine;
    let destroyed = false;
    if (machine !== null && machine.container.running) {
      await this.#destroyContainer(machine, "off");
      destroyed = true;
    }
    await this.#clearStop();
    await this.ctx.storage.deleteAlarm();
    const record = await this.ctx.storage.get<DirectoryBackupRecord>(KEY.backup);
    return { destroyed, archiveKept: record !== undefined };
  }

  async status(): Promise<StatusReport> {
    const machine = this.machine;
    const record = await this.ctx.storage.get<DirectoryBackupRecord>(KEY.backup);
    const timings = await this.#readTimings();
    return {
      running: machine?.container.running ?? false,
      ready: machine !== null && this.#isReady(machine),
      stopping: await this.#isStopRequested(),
      off: this.#isOff || (await this.#isOffStored()),
      runningCommands: this.#runningCommands,
      idleLimitMs: this.#idleLimitMs,
      lastActivity: (await this.ctx.storage.get<number>(KEY.lastActivity)) ?? null,
      savedAt: (await this.ctx.storage.get<number>(KEY.savedAt)) ?? null,
      hasUnsavedCommands: await this.#hasUnsavedCommands(),
      backup: record === undefined ? null : { id: record.id, size: record.size, sha256: record.sha256 },
      lastStart: timings.lastStart,
      lastSave: timings.lastSave,
    };
  }

  // ---- Alarm: off, stop, idle stop and checkpoints ("Save a sandbox automatically", adapted to DirectoryBackup) ----

  override async alarm(): Promise<void> {
    const machine = this.machine;
    if (machine === null) return;
    if (this.#isOff || (await this.#isOffStored())) {
      if (machine.container.running) await this.#destroyContainer(machine, "off");
      return;
    }
    if (await this.#isStopRequested()) await this.#finishStop(machine);
    else await this.#checkIdle(machine);
    await this.#chargeAwakeTime(machine);
  }

  async #checkIdle(machine: ComputerMachine): Promise<void> {
    if (!machine.container.running) return;
    if (this.#setup === null) {
      // A running container this instance never prepared (an attach or a failed start's cleanup went wrong): discard
      // it if its restore never finished, otherwise adopt it.
      if (await this.#discardIfBootUnfinished(machine)) return;
      await this.#ensureRunning(machine);
    }
    if (!this.#isReady(machine) || this.#saveRun !== null) {
      await this.#scheduleNextCheck(machine);
      return;
    }
    const now = Date.now();
    const requestsBefore = this.#requestCount;
    const lastActivity = await this.#readNumber(KEY.lastActivity);
    const savedAt = await this.#readNumber(KEY.savedAt);
    const isQuiet = this.#busy === 0;
    const isIdle = isQuiet && now - lastActivity > this.#idleLimitMs;
    // A clean /workspace still matches its archive, so an idle stop skips re-uploading it.
    const isDirty = await this.#hasUnsavedCommands();
    const needsCheckpoint = isQuiet && isDirty && now - savedAt > CHECKPOINT_INTERVAL_MS;

    let isSaveFailed = false;
    if ((isIdle && isDirty) || needsCheckpoint) {
      const reason: SaveReason = isIdle ? "idle" : "checkpoint";
      try {
        await this.#saveWorkspace(machine, reason);
      } catch (error) {
        logError("computer_save_failed", error, { reason, detail: describeComputerError(error) });
        isSaveFailed = true;
      }
    }
    // A stop that landed during the save owns what happens next. Finished here, the idle destroy cannot delete its alarm
    // and the next check cannot postpone it.
    if (await this.#isStopRequested()) {
      await this.#finishStop(machine);
      return;
    }
    if (isSaveFailed) {
      // Keep the instance and try again at the next check (recipe).
      await this.#scheduleNextCheck(machine);
      return;
    }

    // No await between this check and #exclusiveStop(): a request arriving later waits for the stop.
    if (isIdle && this.#busy === 0 && this.#stopRun === null && this.#requestCount === requestsBefore) {
      await this.#exclusiveStop(() => this.#destroyContainer(machine, "idle"));
      return;
    }
    await this.#scheduleNextCheck(machine);
  }

  async #finishStop(machine: ComputerMachine): Promise<void> {
    if (this.#busy > 0 || this.#setupInFlight) {
      await this.ctx.storage.setAlarm(Date.now() + STOP_POLL_MS);
      return;
    }
    if (!machine.container.running) {
      await this.#clearStop();
      return;
    }
    if (this.#setup === null) {
      if (await this.#discardIfBootUnfinished(machine)) {
        await this.#clearStop();
        return;
      }
      await this.#ensureRunning(machine);
    }
    if (this.#saveSettled !== null) await this.#saveSettled;
    const isSaveable = !(await this.#isBootUnfinished()) && (await this.#hasUnsavedCommands());
    let isSaved = !isSaveable;
    if (isSaveable) {
      try {
        await this.#saveWorkspace(machine, "stop");
        isSaved = true;
      } catch (error) {
        const failures = (await this.#readNumber(KEY.stopSaveFailures)) + 1;
        if (failures < STOP_SAVE_ATTEMPTS) {
          logWarning("computer_stop_save_failed", { attempt: failures, detail: describeComputerError(error) });
          await this.ctx.storage.put(KEY.stopSaveFailures, failures);
          await machine.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
          await this.ctx.storage.setAlarm(Date.now() + STOP_SAVE_RETRY_MS);
          return;
        }
        logError("computer_stop_unsaved", error, { attempts: failures, detail: describeComputerError(error) });
      }
    }
    await this.#exclusiveStop(() => this.#destroyContainer(machine, isSaved ? "stop" : "stop-unsaved"));
    await this.#clearStop();
  }

  /**
   * Charges the body for the awake time no command paid for, then stops the computer once the day's computer seconds
   * are used up. A charge that fails stays owed for the next check.
   */
  async #chargeAwakeTime(machine: ComputerMachine): Promise<void> {
    const now = Date.now();
    const isRunning = machine.container.running;
    // A span still open on a container that is down and not booting ended unseen; a boot's own span is left open.
    if (!isRunning && !this.#setupInFlight) this.#closeIdleSpan(now, null, UNSEEN_SPAN_LIMIT_MS);
    else if (isRunning && this.#launchedCommands === 0) this.#closeIdleSpan(now, now);
    const seconds = Math.floor((this.ctx.storage.kv.get<number>(KEY.idleMsOwed) ?? 0) / 1000);
    const isStopping = await this.#isStopRequested();
    // A running computer asks at every check, even with nothing to charge, so it learns when commands used up the day.
    if (seconds < 1 && (!isRunning || isStopping)) return;
    const agent = await this.ctx.storage.get<string>(KEY.agent);
    if (agent === undefined) return;
    let charge: AwakeCharge;
    try {
      charge = await (await getAgentByName<Env, AgentBody>(this.env.AGENT_BODY, agent)).chargeComputerAwakeTime(seconds);
    } catch (error) {
      logError("computer_awake_charge_failed", error, { seconds });
      return;
    }
    // Only what the body counted leaves the ledger; time owed during the call waits for the next check.
    this.ctx.storage.kv.put(KEY.idleMsOwed, (this.ctx.storage.kv.get<number>(KEY.idleMsOwed) ?? 0) - seconds * 1000);
    if (charge.remaining < 1 && charge.commandsInFlight === 0) await this.#stopForCap(machine);
  }

  /** The day's computer seconds are used up: save and destroy, as a stop does. The body refuses new commands already. */
  async #stopForCap(machine: ComputerMachine): Promise<void> {
    // A command in flight reserved its seconds within the cap before it started; the check after it ends stops the
    // computer.
    if (!machine.container.running || this.#runningCommands > 0 || (await this.#isStopRequested())) return;
    logInfo("computer_cap_reached");
    await this.ctx.storage.put(KEY.stopRequested, true);
    await this.#finishStop(machine);
  }

  /**
   * Adds the open awake span (KEY.idleSince) to what is owed, ending it at `at`, and opens the next at `next` (null:
   * none). `limitMs` bounds a span whose end nobody saw.
   */
  #closeIdleSpan(at: number, next: number | null, limitMs: number = Number.POSITIVE_INFINITY): void {
    const kv = this.ctx.storage.kv;
    const since = kv.get<number>(KEY.idleSince);
    if (since !== undefined) {
      const spanMs = Math.min(Math.max(0, at - since), limitMs);
      kv.put(KEY.idleMsOwed, (kv.get<number>(KEY.idleMsOwed) ?? 0) + spanMs);
    }
    if (next === null) kv.delete(KEY.idleSince);
    else kv.put(KEY.idleSince, next);
  }

  /** The first command to launch ends the open awake span: from here each command's own run time is charged. */
  #beginCommandSpan(at: number): void {
    this.#launchedCommands += 1;
    if (this.#launchedCommands === 1) this.#closeIdleSpan(at, null);
  }

  /** The last command to end opens a new awake span, while the container is still up. */
  #endCommandSpan(machine: ComputerMachine): void {
    this.#launchedCommands -= 1;
    if (this.#launchedCommands > 0 || !machine.container.running) return;
    if (this.ctx.storage.kv.get<number>(KEY.idleSince) === undefined) this.ctx.storage.kv.put(KEY.idleSince, Date.now());
  }

  // ---- Lifecycle ----

  #isReady(machine: ComputerMachine): boolean {
    return this.#setup !== null && !this.#setupInFlight && this.#stopRun === null && machine.container.running;
  }

  /** Starts the computer for a command; null when it is ready, otherwise why the command is refused. */
  async #startForCommand(machine: ComputerMachine): Promise<ComputerRefusalCode | null> {
    try {
      await this.#ensureRunning(machine);
    } catch (error) {
      if (error instanceof ComputerOffError || this.#isOff) return "off";
      logError("computer_start_failed", error, { detail: describeComputerError(error) });
      return "start_failed";
    }
    // A stop asked for while the computer booted wins over the command that booted it.
    return (await this.#isStopRequested()) ? "stopping" : null;
  }

  async #ensureRunning(machine: ComputerMachine): Promise<StartTiming | null> {
    if (this.#stopSettled !== null) await this.#stopSettled;
    if (this.#isOff || (await this.#isOffStored())) throw new ComputerOffError();
    if (this.#setup === null || (!this.#setupInFlight && !machine.container.running)) {
      this.#setup = this.#trackSetup(this.#prepareContainer(machine));
    }
    return this.#setup;
  }

  async #prepareContainer(machine: ComputerMachine): Promise<StartTiming | null> {
    if (machine.container.running && !(await this.#discardIfBootUnfinished(machine))) {
      await this.#attachToRunningContainer(machine);
      return null;
    }
    return this.#bootContainer(machine);
  }

  #trackSetup(run: Promise<StartTiming | null>): Promise<StartTiming | null> {
    this.#setupInFlight = true;
    const tracked: Promise<StartTiming | null> = run.then(
      (timing) => {
        this.#setupInFlight = false;
        return timing;
      },
      (error: unknown) => {
        this.#setupInFlight = false;
        if (this.#setup === tracked) this.#setup = null;
        throw error;
      },
    );
    return tracked;
  }

  async #recoverAfterRestart(machine: ComputerMachine): Promise<void> {
    if (await this.#isOffStored()) {
      this.#isOff = true;
      await this.#destroyContainer(machine, "off");
      this.#setup = null;
      return;
    }
    if (await this.#discardIfBootUnfinished(machine)) {
      this.#setup = null;
      return;
    }
    await this.#attachToRunningContainer(machine);
  }

  /** `booting` is set before start() and cleared only after a restore finished or the container is gone. */
  async #isBootUnfinished(): Promise<boolean> {
    return (await this.ctx.storage.get<boolean>(KEY.booting)) === true;
  }

  /**
   * Destroys a running container whose restore never finished (its object died mid-boot, or a failed start could not
   * destroy it). Its /workspace may be empty, and adopting it would let the next save replace the only good archive.
   * Returns whether it destroyed one.
   */
  async #discardIfBootUnfinished(machine: ComputerMachine): Promise<boolean> {
    if (!(await this.#isBootUnfinished())) return false;
    await this.#destroyContainer(machine, "boot-interrupted");
    return true;
  }

  /** Intercept handlers and the inactivity timeout belong to the object instance, not the container. */
  async #attachToRunningContainer(machine: ComputerMachine): Promise<void> {
    // The container stayed up while this object was gone. An open span goes on; with none open (a command ran then),
    // one opens now.
    if (this.#launchedCommands === 0 && this.ctx.storage.kv.get<number>(KEY.idleSince) === undefined) {
      this.ctx.storage.kv.put(KEY.idleSince, Date.now());
    }
    const props = await this.#outboundProps();
    await machine.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    // Backup route before the catch-all (sandbox/reference/directory-backups, intercept()).
    await machine.backups.intercept();
    await machine.interceptHttps(props);
    await machine.interceptHttp(props);
    await this.#ensureAlarm();
  }

  async #bootContainer(machine: ComputerMachine): Promise<StartTiming> {
    const container = machine.container;
    const image = container.images["base"];
    if (image === undefined) throw new Error("wrangler.jsonc has no containers[0].images.base");
    const props = await this.#outboundProps();
    await machine.interceptHttps(props);
    await this.ctx.storage.put(KEY.booting, true);
    // No await from this check to start(): a disable() that ran first is seen here, and one that runs later destroys
    // what this starts.
    if (this.#isOff) {
      await this.ctx.storage.put(KEY.booting, false);
      throw new ComputerOffError();
    }

    const startedAt = Date.now();
    // A span still open belongs to a container that stopped unseen. The boot opens the next: no command pays for the
    // start and the restore.
    this.#closeIdleSpan(startedAt, startedAt, UNSEEN_SPAN_LIMIT_MS);
    try {
      container.start({ image, instance: INSTANCE_TYPE, enableInternet: false });
      await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
      // The backup route must precede the HTTP catch-all, or the catch-all receives the backup traffic and every backup
      // fails with BACKUP_TRANSFER.
      await machine.backups.intercept();
      await machine.interceptHttp(props);
      const ca = await this.#waitUntilReady(machine);
      const readyAt = Date.now();
      const restored = await this.#restoreWorkspace(machine);
      const finishedAt = Date.now();
      // /workspace now matches the archive (or is the image's empty one when there is none).
      await this.ctx.storage.put({
        [KEY.lastActivity]: finishedAt,
        [KEY.savedAt]: finishedAt,
        [KEY.savedCommandCount]: await this.#readNumber(KEY.commandCount),
        [KEY.booting]: false,
      });
      await this.#ensureAlarm();
      const timing: StartTiming = {
        at: startedAt,
        coldStartMs: readyAt - startedAt,
        restoreMs: restored?.ms ?? null,
        restoreBytes: restored?.bytes ?? null,
        ca,
        totalMs: finishedAt - startedAt,
      };
      await this.#recordEvent({ kind: "start", ...timing });
      return timing;
    } catch (error) {
      // A running container with an empty or unready /workspace must not survive: the next save would replace the only
      // good archive with it.
      await this.#destroyAfterFailedStart(machine, error);
      throw new Error(`starting the computer failed: ${describeComputerError(error)}`, { cause: error });
    }
  }

  async #destroyAfterFailedStart(machine: ComputerMachine, cause: unknown): Promise<void> {
    try {
      await this.#destroyContainer(machine, "start-failed");
    } catch (destroyError) {
      // `booting` stays set, so no save can run and the container is discarded when found.
      logError("computer_destroy_after_failed_start_failed", destroyError, { startError: describeComputerError(cause) });
    }
  }

  async #waitUntilReady(machine: ComputerMachine): Promise<CaStatus> {
    const process = await machine.container.exec(["sh", "-c", READY_SCRIPT]);
    const output = await process.output();
    if (output.exitCode !== 0) {
      throw new Error(`readiness check exited ${output.exitCode}: ${decodeText(output.stderr)}`);
    }
    return decodeText(output.stdout) === "installed" ? "installed" : "missing";
  }

  async #restoreWorkspace(machine: ComputerMachine): Promise<{ ms: number; bytes: number } | null> {
    const record = await this.ctx.storage.get<DirectoryBackupRecord>(KEY.backup);
    if (record === undefined) return null;
    const startedAt = Date.now();
    await machine.backups.restore(record);
    return { ms: Date.now() - startedAt, bytes: record.size };
  }

  #exclusiveStop(work: () => Promise<void>): Promise<void> {
    const run = work();
    this.#stopRun = run;
    this.#stopSettled = Promise.allSettled([run]).then(() => undefined);
    return run.finally(() => {
      if (this.#stopRun === run) {
        this.#stopRun = null;
        this.#stopSettled = null;
      }
    });
  }

  async #destroyContainer(machine: ComputerMachine, reason: StopReason): Promise<void> {
    const wasRunning = machine.container.running;
    if (wasRunning) await machine.container.destroy(reason);
    this.#closeIdleSpan(Date.now(), null, wasRunning ? Number.POSITIVE_INFINITY : UNSEEN_SPAN_LIMIT_MS);
    // #setup stays: it may be the boot that called this, and #ensureRunning() prepares again whenever the container is
    // not running. Only now, with the container gone, can an unfinished boot no longer be saved by mistake.
    await this.ctx.storage.put(KEY.booting, false);
    await this.ctx.storage.deleteAlarm();
    // With the container gone nothing is left to stop. Cleared after the alarm is deleted: a stop that landed during
    // this destroy would otherwise keep its flag with no alarm to finish it, and refuse every later command.
    await this.#clearStop();
    await this.#recordEvent({ kind: "stop", at: Date.now(), reason });
    logInfo("computer_stopped", { reason });
  }

  async #ensureAlarm(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + CHECK_INTERVAL_MS);
  }

  async #scheduleNextCheck(machine: ComputerMachine): Promise<void> {
    await machine.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    await this.ctx.storage.setAlarm(Date.now() + CHECK_INTERVAL_MS);
  }

  async #isOffStored(): Promise<boolean> {
    return (await this.ctx.storage.get<boolean>(KEY.off)) === true;
  }

  async #isStopRequested(): Promise<boolean> {
    return (await this.ctx.storage.get<boolean>(KEY.stopRequested)) === true;
  }

  async #clearStop(): Promise<void> {
    await this.ctx.storage.delete([KEY.stopRequested, KEY.stopSaveFailures]);
  }

  #signalCommands(signal: number): void {
    for (const process of this.#processes) this.#signalProcess(process, signal);
  }

  #signalProcess(process: ExecProcess, signal: number): void {
    try {
      process.kill(signal);
    } catch (error) {
      // The process may have exited between the check and the signal; its own exec still reports how it ended.
      logWarning("computer_signal_failed", { signal, detail: describeComputerError(error) });
    }
  }

  // ---- The agent this computer belongs to ----

  async #rememberAgent(agent: string): Promise<void> {
    if (!isWellFormedName(agent)) throw new Error("exec needs the agent's well-formed name");
    const stored = await this.ctx.storage.get<string>(KEY.agent);
    if (stored === undefined) {
      await this.ctx.storage.put(KEY.agent, agent);
      return;
    }
    // Objects are keyed by agent name, so another name means a caller bug; carrying on would count this computer's
    // requests against another agent's caps and keys.
    if (stored !== agent) throw new Error("this computer belongs to another agent");
  }

  async #outboundProps(): Promise<OutboundProps> {
    const agent = await this.ctx.storage.get<string>(KEY.agent);
    if (agent === undefined) throw new Error("the computer does not know its agent yet");
    return { agent };
  }

  // ---- Saving ----

  /** Joins a save already in flight instead of starting a second one. */
  #saveWorkspace(machine: ComputerMachine, reason: SaveReason): Promise<SaveTiming> {
    if (this.#saveRun !== null) return this.#saveRun;
    const run = this.#performSave(machine, reason);
    this.#saveRun = run;
    this.#saveSettled = Promise.allSettled([run]).then(() => undefined);
    return run.finally(() => {
      if (this.#saveRun === run) {
        this.#saveRun = null;
        this.#saveSettled = null;
      }
    });
  }

  async #performSave(machine: ComputerMachine, reason: SaveReason): Promise<SaveTiming> {
    // The checks every save path passes: an unrestored /workspace must never replace the archive, and an agent that is
    // off is never saved again.
    if (await this.#isBootUnfinished()) throw new Error("refusing to save: /workspace was never restored in this container");
    if (this.#isOff || (await this.#isOffStored())) throw new Error("refusing to save: the computer is off");
    const previous = await this.ctx.storage.get<DirectoryBackupRecord>(KEY.backup);
    // No command runs during a save, so the archive holds every command counted so far.
    const commandCount = await this.#readNumber(KEY.commandCount);
    const startedAt = Date.now();
    const record = await machine.backups.backup({ dir: WORKSPACE_DIR, name: reason });
    const timing: SaveTiming = { at: startedAt, ms: Date.now() - startedAt, bytes: record.size, reason, backupId: record.id };
    // Recipe: savedAt marks when the save began.
    await this.ctx.storage.put({ [KEY.backup]: record, [KEY.savedAt]: startedAt, [KEY.savedCommandCount]: commandCount });
    await this.#recordEvent({ kind: "save", ...timing });
    if (previous !== undefined && previous.id !== record.id) await this.#deleteSupersededBackup(machine, previous);
    return timing;
  }

  async #deleteSupersededBackup(machine: ComputerMachine, previous: DirectoryBackupRecord): Promise<void> {
    try {
      await machine.backups.delete(previous);
    } catch (error) {
      // The new record is already stored; a leftover object costs storage, not correctness.
      logError("computer_old_backup_delete_failed", error, { backupId: previous.id, detail: describeComputerError(error) });
    }
  }

  async #hasUnsavedCommands(): Promise<boolean> {
    return (await this.#readNumber(KEY.commandCount)) > (await this.#readNumber(KEY.savedCommandCount));
  }

  // ---- Commands ----

  async #runCommand(
    machine: ComputerMachine,
    { cmd, timeoutSec, rawStdoutCapBytes }: ExecRequest,
    live: LiveOutput | null,
  ): Promise<Omit<ExecResult, "sessionStartedAt">> {
    // timeoutSec is spliced into the shell script below, so only a plain integer may pass.
    if (!Number.isSafeInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > MAX_TIMEOUT_SEC) {
      throw new RangeError(`timeoutSec must be an integer from 1 to ${MAX_TIMEOUT_SEC}`);
    }
    if (
      rawStdoutCapBytes !== undefined &&
      (!Number.isSafeInteger(rawStdoutCapBytes) || rawStdoutCapBytes < 1 || rawStdoutCapBytes > MAX_RAW_STDOUT_BYTES)
    ) {
      throw new RangeError(`rawStdoutCapBytes must be an integer from 1 to ${MAX_RAW_STDOUT_BYTES}`);
    }
    const startedAt = Date.now();
    // The command travels as "$1", never spliced into the script, so no quoting can break out. `exec` makes timeout(1)
    // the process this object holds, so the SIGTERM a stop sends reaches it, and it passes the signal to the
    // command's whole process group before its own SIGKILL.
    const argv = ["bash", "-lc", `exec timeout --kill-after=${KILL_AFTER_SEC} ${timeoutSec} bash -lc "$1"`, "agent-exec", cmd];
    this.#beginCommandSpan(startedAt);
    try {
      const process = await this.#launch(machine, argv);
      this.#processes.add(process);
      try {
        // A stop that landed while the launch was in flight found no process to signal.
        if (await this.#isStopRequested()) this.#signalProcess(process, SIGTERM);
        return await this.#collect(process, { timeoutSec, startedAt, live, rawStdoutCapBytes: rawStdoutCapBytes ?? null });
      } finally {
        this.#processes.delete(process);
      }
    } finally {
      this.#endCommandSpan(machine);
    }
  }

  async #launch(machine: ComputerMachine, argv: string[]): Promise<ExecProcess> {
    try {
      return await machine.container.exec(argv, { cwd: WORKSPACE_DIR, env: EXEC_ENV });
    } catch (error) {
      // The command may or may not have started (containers/api, "Error handling and retry safety").
      throw new Error(`exec could not confirm launch: ${describeComputerError(error)}`, { cause: error });
    }
  }

  async #collect(
    process: ExecProcess,
    { timeoutSec, startedAt, live, rawStdoutCapBytes }: CollectOptions,
  ): Promise<Omit<ExecResult, "sessionStartedAt">> {
    const isRaw = rawStdoutCapBytes !== null;
    // A raw capture is a file's bytes, never shown live: decoding them as text would garble them.
    const stdout = captureStream(
      process.stdout,
      rawStdoutCapBytes ?? OUTPUT_CAP_BYTES,
      live === null || isRaw ? null : (chunk) => live.write("stdout", chunk),
    );
    const stderr = captureStream(process.stderr, OUTPUT_CAP_BYTES, live === null ? null : (chunk) => live.write("stderr", chunk));
    const deadlineMs = (timeoutSec + KILL_AFTER_SEC) * 1000 + EXEC_DEADLINE_SLACK_MS;
    const exit = await settleWithin(process.exitCode, deadlineMs);
    if (exit.timedOut) process.kill(SIGKILL);
    const drained = await settleWithin(Promise.all([stdout.done, stderr.done]), STREAM_DRAIN_GRACE_MS);
    let outputError: string | null = null;
    if (drained.timedOut) {
      outputError = "output streams stayed open after the command ended; a background process may still hold them";
      await this.#cancelCaptures([stdout, stderr]);
    } else {
      const streamError = drained.value.find((error) => error !== null) ?? null;
      outputError = streamError === null ? null : describeComputerError(streamError);
    }

    const exitCode = exit.timedOut ? null : exit.value;
    const out = stdout.result();
    const err = stderr.result();
    return {
      exitCode,
      timeLimitHit: exitCode !== null && TIMEOUT_EXIT_CODES.has(exitCode),
      deadlineExceeded: exit.timedOut,
      stdout: isRaw ? "" : out.text,
      stderr: err.text,
      stdoutBytes: out.bytes,
      stderrBytes: err.bytes,
      stdoutTruncated: out.truncated,
      stderrTruncated: err.truncated,
      stdoutRaw: isRaw ? stdout.keptBytes() : null,
      outputError,
      durationMs: Date.now() - startedAt,
    };
  }

  async #cancelCaptures(captures: readonly StreamCapture[]): Promise<void> {
    const results = await Promise.allSettled(captures.map((capture) => capture.cancel("drain deadline")));
    for (const result of results) {
      if (result.status === "rejected") logError("computer_output_cancel_failed", result.reason);
    }
  }

  // ---- Stored numbers and timings ----

  async #readNumber(key: string): Promise<number> {
    return (await this.ctx.storage.get<number>(key)) ?? 0;
  }

  async #readTimings(): Promise<Timings> {
    return (await this.ctx.storage.get<Timings>(KEY.timings)) ?? EMPTY_TIMINGS;
  }

  async #recordEvent(event: TimingEvent): Promise<void> {
    const timings = await this.#readTimings();
    const next: Timings = {
      lastStart: event.kind === "start" ? startTimingOf(event) : timings.lastStart,
      lastSave: event.kind === "save" ? saveTimingOf(event) : timings.lastSave,
      history: [...timings.history, event].slice(-HISTORY_LIMIT),
    };
    await this.ctx.storage.put(KEY.timings, next);
  }
}

function startTimingOf({ kind: _kind, ...timing }: Extract<TimingEvent, { kind: "start" }>): StartTiming {
  return timing;
}

function saveTimingOf({ kind: _kind, ...timing }: Extract<TimingEvent, { kind: "save" }>): SaveTiming {
  return timing;
}
