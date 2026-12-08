import type { CapRefusal, CommandRecord, ComputerRefused, ExecOutcome } from "./body";
import { SESSIONS_MAX_LIMIT } from "./body";
import { secondsUntilNextUtcDay } from "./caps";
import { DEFAULT_TIMEOUT_SEC, MAX_TIMEOUT_SEC, type SaveTiming, type StartTiming, type StatusReport } from "./computer";
import { bodyOf, entryFor, type Handler, type RouteContext } from "./handlers";
import { field, json, notFound, readJsonObject, refuse } from "./http";
import { logError } from "./log";
import { isNetworkMode } from "./network";

/*
 * The computer's routes (plan 4.4), for the API, which calls them as the agent's tools (D3). Every one goes to the
 * agent's body, which owns the guard and is the only caller of the computer. Answers use snake_case, like the request
 * fields, and are built field by field: nothing the body returns reaches the API unless it is listed here.
 */

/* A command may be up to 64 KiB (the S0 limit), so this route reads a larger body than the 16 KiB of the others. */
const MAX_CMD_BYTES = 64 * 1024;
const MAX_EXEC_BODY_BYTES = 96 * 1024;
const DEFAULT_SESSIONS_LIMIT = 20;

/* Matches a decimal integer of 1 to 3 digits with no sign, spaces or leading zeros: the only form `limit` takes. */
const LIMIT_PATTERN = /^[1-9]\d{0,2}$/;
/* Matches a stream id (spec section 2): 8 to 64 letters, digits, "_" or "-". */
const STREAM_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
/* Matches an output offset: 0, or a decimal integer of up to 9 digits with no sign or leading zero. */
const OFFSET_PATTERN = /^(?:0|[1-9]\d{0,8})$/;

/** The stream id of an exec: absent is null, malformed is undefined. */
function parseStreamId(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === "string" && STREAM_ID_PATTERN.test(value) ? value : undefined;
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** A command is any non-blank text without NUL (it travels as one argv entry, and argv cannot hold NUL). */
function parseCmd(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "" || value.includes("\0")) return null;
  return byteLength(value) <= MAX_CMD_BYTES ? value : null;
}

function parseTimeout(value: unknown): number | null {
  if (value === undefined) return DEFAULT_TIMEOUT_SEC;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MAX_TIMEOUT_SEC) return null;
  return value;
}

/** The directory row for a computer route: unknown names are a 404, a half-made agent has no computer yet. */
async function liveEntry(context: RouteContext): Promise<{ readonly name: string } | Response> {
  const entry = await entryFor(context);
  if (entry === null) return notFound();
  if (entry.state === "creating") return refuse(409, "not_ready");
  // A row marked off still goes to the body: it refuses with 410 and repeats the computer's switch-off.
  return { name: entry.name };
}

function capRefusal(refusal: CapRefusal, now: number): Response {
  const { day, used, cap, remaining } = refusal;
  return refuse(
    429,
    "cap",
    { kind: "computer_seconds", day, used, cap, remaining },
    { "Retry-After": String(secondsUntilNextUtcDay(now)) },
  );
}

function computerRefusal(refusal: ComputerRefused): Response {
  switch (refusal.reason) {
    case "missing":
      return refuse(409, "not_ready");
    case "off":
      return refuse(410, "off");
    case "stopped":
      return refuse(423, "stopped");
    case "level":
      return refuse(403, "level");
    case "stopping":
      return refuse(409, "stopping");
    case "busy":
      return refuse(429, "busy");
    case "not_running":
      return refuse(409, "not_running");
    case "command_running":
      return refuse(409, "command_running");
    // Its own code, apart from computer_unavailable: the API writes no "may have run" receipt for a command that never
    // started.
    case "start_failed":
      return refuse(503, "start_failed");
    case "unavailable":
      return refuse(503, "computer_unavailable");
  }
}

function execAnswer(name: string, outcome: Extract<ExecOutcome, { ok: true }>): Record<string, unknown> {
  const { result } = outcome;
  return {
    name,
    exit_code: result.exitCode,
    time_limit_hit: result.timeLimitHit,
    deadline_exceeded: result.deadlineExceeded,
    stdout: result.stdout,
    stderr: result.stderr,
    stdout_bytes: result.stdoutBytes,
    stderr_bytes: result.stderrBytes,
    stdout_truncated: result.stdoutTruncated,
    stderr_truncated: result.stderrTruncated,
    output_error: result.outputError,
    ms: result.durationMs,
    timeout_sec: outcome.timeoutSec,
    charged_seconds: outcome.chargedSeconds,
    cmd_sha256: outcome.cmdSha256,
    session_started_at: result.sessionStartedAt,
    mode: outcome.mode,
  };
}

function startAnswer(timing: StartTiming | null): Record<string, unknown> | null {
  if (timing === null) return null;
  return {
    at: timing.at,
    cold_start_ms: timing.coldStartMs,
    restore_ms: timing.restoreMs,
    restore_bytes: timing.restoreBytes,
    ca: timing.ca,
    total_ms: timing.totalMs,
  };
}

function saveAnswer(timing: SaveTiming | null): Record<string, unknown> | null {
  if (timing === null) return null;
  return { at: timing.at, ms: timing.ms, bytes: timing.bytes, reason: timing.reason, backup_id: timing.backupId };
}

function statusAnswer(computer: StatusReport): Record<string, unknown> {
  return {
    running: computer.running,
    ready: computer.ready,
    stopping: computer.stopping,
    off: computer.off,
    running_commands: computer.runningCommands,
    idle_limit_ms: computer.idleLimitMs,
    last_activity: computer.lastActivity,
    saved_at: computer.savedAt,
    has_unsaved_commands: computer.hasUnsavedCommands,
    backup: computer.backup,
    last_start: startAnswer(computer.lastStart),
    last_save: saveAnswer(computer.lastSave),
  };
}

function commandAnswer(command: CommandRecord): Record<string, unknown> {
  return {
    started_at: command.startedAt,
    ms: command.ms,
    exit_code: command.exitCode,
    cmd_sha256: command.cmdSha256,
    bytes_out: command.bytesOut,
    charged_seconds: command.chargedSeconds,
    session_started_at: command.sessionStartedAt,
    status: command.status,
  };
}

export const computerExec: Handler = async (context) => {
  const entry = await liveEntry(context);
  if (entry instanceof Response) return entry;
  const parsed = await readJsonObject(context.request, MAX_EXEC_BODY_BYTES);
  if (!parsed.ok) return parsed.response;
  const cmd = parseCmd(field(parsed.value, "cmd"));
  if (cmd === null) return refuse(400, "cmd_invalid");
  const timeoutSec = parseTimeout(field(parsed.value, "timeout_sec"));
  if (timeoutSec === null) return refuse(400, "timeout_invalid");
  const streamId = parseStreamId(field(parsed.value, "stream_id"));
  if (streamId === undefined) return refuse(400, "stream_id_invalid");

  let outcome: ExecOutcome;
  try {
    const input = streamId === null ? { cmd, timeoutSec } : { cmd, timeoutSec, streamId };
    outcome = await (await bodyOf(context.env, entry.name)).computerExec(input);
  } catch (error) {
    // The error never carries the command: the body and the computer keep it out of their messages. The command may
    // have run, so this is never start_failed.
    logError("computer_exec_failed", error, { name: entry.name });
    return refuse(503, "computer_unavailable");
  }
  if (outcome.ok) return json(200, execAnswer(entry.name, outcome));
  return outcome.reason === "cap" ? capRefusal(outcome, context.now) : computerRefusal(outcome);
};

export const computerStatus: Handler = async (context) => {
  const entry = await liveEntry(context);
  if (entry instanceof Response) return entry;
  const outcome = await (await bodyOf(context.env, entry.name)).computerStatus();
  if (!outcome.ok) return refuse(409, "not_ready");
  return json(200, {
    name: entry.name,
    state: outcome.state,
    level: outcome.level,
    mode: outcome.mode,
    computer: statusAnswer(outcome.computer),
  });
};

export const computerSave: Handler = async (context) => {
  const entry = await liveEntry(context);
  if (entry instanceof Response) return entry;
  let outcome;
  try {
    outcome = await (await bodyOf(context.env, entry.name)).computerSave();
  } catch (error) {
    logError("computer_save_failed", error, { name: entry.name });
    return refuse(503, "computer_unavailable");
  }
  return outcome.ok ? json(200, { name: entry.name, saved: saveAnswer(outcome.saved) }) : computerRefusal(outcome);
};

export const computerStop: Handler = async (context) => {
  const entry = await liveEntry(context);
  if (entry instanceof Response) return entry;
  const outcome = await (await bodyOf(context.env, entry.name)).computerStop();
  return outcome.ok ? json(200, { name: entry.name, computer: outcome.state }) : computerRefusal(outcome);
};

export const computerMode: Handler = async (context) => {
  const entry = await liveEntry(context);
  if (entry instanceof Response) return entry;
  const parsed = await readJsonObject(context.request);
  if (!parsed.ok) return parsed.response;
  const mode = field(parsed.value, "mode");
  if (!isNetworkMode(mode)) return refuse(400, "mode_invalid");
  const outcome = await (await bodyOf(context.env, entry.name)).computerSetMode(mode);
  return outcome.ok ? json(200, { name: entry.name, mode: outcome.mode }) : computerRefusal(outcome);
};

/**
 * The live output of a command started with `stream_id`, from the char offset `from` (spec section 2). An id the
 * computer does not hold (not started yet, or dropped) answers empty and not done, never 404: the API reads any 404
 * from the body as "no such agent".
 */
export const computerOutput: Handler = async (context) => {
  const entry = await liveEntry(context);
  if (entry instanceof Response) return entry;
  const streamId = context.params["stream_id"];
  if (streamId === undefined || !STREAM_ID_PATTERN.test(streamId)) return refuse(400, "stream_id_invalid");
  const raw = new URL(context.request.url).searchParams.get("from");
  if (raw !== null && !OFFSET_PATTERN.test(raw)) return refuse(400, "from_invalid");
  const outcome = await (await bodyOf(context.env, entry.name)).computerOutput(streamId, raw === null ? 0 : Number(raw));
  if (!outcome.ok) return refuse(409, "not_ready");
  return json(200, { text: outcome.text, next: outcome.next, done: outcome.done });
};

export const computerSessions: Handler = async (context) => {
  const entry = await liveEntry(context);
  if (entry instanceof Response) return entry;
  const raw = new URL(context.request.url).searchParams.get("limit");
  if (raw !== null && (!LIMIT_PATTERN.test(raw) || Number(raw) > SESSIONS_MAX_LIMIT)) return refuse(400, "limit_invalid");
  const limit = raw === null ? DEFAULT_SESSIONS_LIMIT : Number(raw);
  const outcome = await (await bodyOf(context.env, entry.name)).computerSessions(limit);
  if (!outcome.ok) return refuse(409, "not_ready");
  return json(200, { name: entry.name, commands: outcome.commands.map(commandAnswer) });
};
