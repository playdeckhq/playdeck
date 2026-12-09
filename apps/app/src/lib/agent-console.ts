/**
 * The owner's console for their own agent: its name, Stop now and Resume, and its computer. The API's routes
 * (services/api/api/agent_body.py and the agent routes beside it) find the owner's agent themselves from the sign-in,
 * so nothing here names an agent, except the name being chosen when one is made.
 */
import { apiGet, apiPost } from "./api";
import { verifiedOwnerLabel } from "./owner-words";

export type AgentLevel = "visitor" | "verified" | "facts" | "off";
export type CapKind = "computer_seconds" | "outbound_requests" | "mail_sent";

export interface CapUsage {
  used: number;
  cap: number;
  remaining: number;
}

export interface AgentSummary {
  name: string;
  state: "creating" | "active" | "stopped";
  /** The level the agent's body last got from the API. */
  level: string;
  stopped: boolean;
  /** Today's use of each daily allowance (UTC day). Null while the agent is still being set up. */
  caps: Partial<Record<CapKind, CapUsage>> | null;
}

export interface AgentOverview {
  /** False while this server has no agents with their own computer. `agent` is then null. */
  configured: boolean;
  /** The owner's level as the API reads it now: the one the API itself goes by. */
  level: AgentLevel;
  agent: AgentSummary | null;
}

export interface CreatedAgent {
  name: string;
  state: string;
  level: string;
}

/** The answer to Stop now and Resume: the body's own `{name, stopped}` under `agent`. */
export interface StopOrResumeAnswer {
  name: string;
  agent: { name: string; stopped: boolean };
}

export const NETWORK_MODES = ["off", "packages", "open"] as const;
export type NetworkMode = (typeof NETWORK_MODES)[number];

export interface SaveRecord {
  /** Unix milliseconds, like every time the computer reports. */
  at: number;
  ms: number;
  /** The size of the stored save. */
  bytes: number;
  reason: "manual" | "idle" | "checkpoint" | "stop";
  backup_id: string;
}

export interface ComputerReport {
  running: boolean;
  /** Started and its saved files brought back: a command can run. */
  ready: boolean;
  /** A sleep or a Stop now is waiting for running commands to end, or for its save. */
  stopping: boolean;
  off: boolean;
  running_commands: number;
  idle_limit_ms: number;
  last_activity: number | null;
  saved_at: number | null;
  has_unsaved_commands: boolean;
  backup: { id: string; size: number; sha256: string } | null;
  last_start: {
    at: number;
    cold_start_ms: number;
    restore_ms: number | null;
    restore_bytes: number | null;
    ca: string;
    total_ms: number;
  } | null;
  last_save: SaveRecord | null;
}

/** The body's computer status, passed on by the API as it came. */
export interface ComputerStatus {
  name: string;
  state: "active" | "stopped" | "off";
  level: string;
  mode: NetworkMode;
  computer: ComputerReport;
}

/** One command the agent ran. The body keeps no command text and no output: only this. */
export interface CommandRecord {
  started_at: number;
  ms: number | null;
  exit_code: number | null;
  /** SHA-256 of the command text, as hex. */
  cmd_sha256: string;
  bytes_out: number | null;
  charged_seconds: number | null;
  session_started_at: number | null;
  status: "running" | "done" | "refused" | "failed";
}

export interface ComputerAnswer {
  status: ComputerStatus;
  /** Newest first. */
  sessions: CommandRecord[];
}

// ── Calls ───────────────────────────────────────────────────────────

export function getAgent(): Promise<AgentOverview> {
  return apiGet<AgentOverview>("/api/agent", { noCache: true });
}

export function createAgent(name: string): Promise<CreatedAgent> {
  return apiPost<CreatedAgent>("/api/agent", { name });
}

export function stopAgent(): Promise<StopOrResumeAnswer> {
  return apiPost<StopOrResumeAnswer>("/api/agent/stop", {});
}

export function resumeAgent(): Promise<StopOrResumeAnswer> {
  return apiPost<StopOrResumeAnswer>("/api/agent/resume", {});
}

/** Never wakes the computer. */
export function getComputer(): Promise<ComputerAnswer> {
  return apiGet<ComputerAnswer>("/api/agent/computer", { noCache: true });
}

export function setNetworkMode(mode: NetworkMode): Promise<{ name: string; mode: NetworkMode }> {
  return apiPost<{ name: string; mode: NetworkMode }>("/api/agent/computer/mode", { mode });
}

export function saveComputer(): Promise<{ saved: SaveRecord }> {
  return apiPost<{ saved: SaveRecord }>("/api/agent/computer/save", {});
}

/** Saves, then puts the computer to sleep. The agent stays active: this is not Stop now. */
export function sleepComputer(): Promise<{ computer: "stopping" | "not_running" }> {
  return apiPost<{ computer: "stopping" | "not_running" }>("/api/agent/computer/stop", {});
}

/**
 * What the computer answered when the owner used it directly from the desktop: the same object the agent's own
 * tools get (`status` is "done" with the output, or "error" with `error_message`), so one reader shows both.
 */
export type ComputerToolAnswer = Record<string, unknown>;

// The request stays open, with nothing coming back, until the command ends. A front door may cut a request that is
// silent for long (100 seconds is a usual limit; ours is not measured), and the command would then finish unseen.
// A command typed at a prompt is given a minute, well under that, and is ended there with a line that says so.
const OWNER_COMMAND_SECONDS = 60;

/** Runs one command the owner typed, on their own agent's computer. It wakes the computer and uses its time. */
export function runOnComputer(cmd: string): Promise<ComputerToolAnswer> {
  return apiPost<ComputerToolAnswer>("/api/agent/computer/run", { cmd, timeout_sec: OWNER_COMMAND_SECONDS });
}

export function listFolder(path: string, signal?: AbortSignal): Promise<ComputerToolAnswer> {
  return apiGet<ComputerToolAnswer>(`/api/agent/computer/files?path=${encodeURIComponent(path)}`, { noCache: true, signal });
}

export function readFileAt(path: string): Promise<ComputerToolAnswer> {
  return apiGet<ComputerToolAnswer>(`/api/agent/computer/file?path=${encodeURIComponent(path)}`, { noCache: true });
}

/**
 * What the owner's agent did after `after`, whatever started it: a scheduled task, a mail, Telegram, the chat page.
 * The answer is read by lib/agent-activity.ts, which checks its shape. Answers 404 on an API without the feed.
 */
export function getActivity(after: number, limit: number, signal: AbortSignal): Promise<unknown> {
  return apiGet<unknown>(`/api/agent/activity?after=${after}&limit=${limit}`, { noCache: true, signal });
}

// ── Names ───────────────────────────────────────────────────────────

export const NAME_MIN = 3;
export const NAME_MAX = 30;

/*
 * Matches a name the body accepts (services/agents/src/names.ts, NAME_PATTERN): 3 to 30 characters (the lookahead)
 * made of runs of a-z and 0-9 joined by single hyphens, so no hyphen at either end and never two in a row.
 */
const NAME_PATTERN = /^(?=.{3,30}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
// Matches one upper-case letter A to Z.
const CAPITAL_LETTER = /[A-Z]/;
// Matches one character a name can never hold: anything but a-z, 0-9 and the hyphen.
const NOT_IN_A_NAME = /[^a-z0-9-]/;

/**
 * What is wrong with a name as typed, in words, or null when its shape is right. Whether a name is reserved or taken
 * only the server can say, when the agent is made.
 */
export function nameProblem(name: string): string | null {
  if (name === "") return "Type a name.";
  if (CAPITAL_LETTER.test(name)) return "Use lower-case letters only.";
  if (NOT_IN_A_NAME.test(name)) return "Use only lower-case letters, digits and hyphens.";
  if (name.startsWith("-") || name.endsWith("-")) return "A name cannot start or end with a hyphen.";
  if (name.includes("--")) return "Use one hyphen at a time.";
  if (name.length < NAME_MIN) return `Use at least ${NAME_MIN} characters.`;
  if (name.length > NAME_MAX) return `Use at most ${NAME_MAX} characters.`;
  // The checks above spell the pattern out one rule at a time. The pattern itself has the last word, so a gap between
  // the two can never let through a name the body would refuse.
  return NAME_PATTERN.test(name) ? null : "Use lower-case letters, digits and single hyphens.";
}

// ── Words ───────────────────────────────────────────────────────────

/** The owner's level in words. On a test network the owner label says so (lib/owner-words.ts). */
export function levelWords(level: string): string {
  switch (level) {
    case "visitor":
      return "Not verified yet";
    case "verified":
      return verifiedOwnerLabel();
    case "facts":
      return `${verifiedOwnerLabel()}, proved adult`;
    case "off":
      return "Switched off on Concordium";
    default:
      return "Not known";
  }
}

export type ComputerPhase = "asleep" | "starting" | "awake" | "stopping" | "off";

export function computerPhase(computer: ComputerReport): ComputerPhase {
  if (computer.off) return "off";
  if (computer.stopping) return "stopping";
  if (computer.running) return computer.ready ? "awake" : "starting";
  return "asleep";
}

/** A phase that ends by itself within seconds, so the page checks again until it has. */
export function isSettling(phase: ComputerPhase): boolean {
  return phase === "starting" || phase === "stopping";
}

/**
 * What each mode lets out of the computer, as services/agents/src/network.ts decides it. Some places are refused in
 * every mode (refuseInEveryMode): private, local and reserved IPv4 addresses, every IPv6 literal, Playdeck's own zone,
 * all of the hosting platform's shared Worker domain, and the Binance and WalletConnect hosts. Open lists them, so it never promises more than that.
 */
export const MODE_WORDS: Record<NetworkMode, { name: string; meaning: string }> = {
  off: {
    name: "Off",
    meaning: "No internet. Every request from the computer is refused.",
  },
  packages: {
    name: "Packages",
    meaning:
      "Downloads only, from npm, PyPI, Debian and GitHub. Git can clone and fetch from GitHub but never push. " +
      "Nothing else gets through. This is where every computer starts.",
  },
  open: {
    name: "Open",
    meaning:
      "Any public website or web service, to read from or send to. Still blocked: private and local addresses, " +
      "addresses written as IPv6 numbers, Playdeck's own addresses, one shared hosting domain, and Binance and " +
      "wallet-connection services.",
  },
};

export function isNetworkMode(value: unknown): value is NetworkMode {
  return NETWORK_MODES.some((mode) => mode === value);
}

const STATUS_WORDS: Record<CommandRecord["status"], string> = {
  running: "Running",
  done: "Done",
  refused: "Refused",
  failed: "Failed",
};

export function isCommandStatus(value: string): value is CommandRecord["status"] {
  return Object.hasOwn(STATUS_WORDS, value);
}

/** The status came over the network, so one this app does not know yet still gets words. */
export function statusWords(status: string): string {
  return isCommandStatus(status) ? STATUS_WORDS[status] : "Not known";
}

/** How a command ended, in words. Exit codes as services/agents/README.md, "Exit codes", explains them. */
export function resultWords(command: CommandRecord): string {
  if (command.status === "running") return "Still running";
  if (command.status === "refused") return "Never started";
  if (command.status === "failed") return "The computer did not report back";
  const code = command.exit_code;
  if (code === null) return "Ended without an exit code";
  if (code === 0) return "Worked";
  // `timeout` exits 124 after its SIGTERM and 137 after its SIGKILL.
  if (code === 124 || code === 137) return "Stopped at its time limit";
  // 143 is the SIGTERM that Stop now, and putting the computer to sleep, send to running commands.
  if (code === 143) return "Ended by Stop now or sleep";
  return `Failed with exit code ${code}`;
}

// Matches the first 12 characters of a hex string, in either case.
const HEX_PREFIX = /^[0-9a-f]{12}/i;

/** The first 12 hex characters of a command's fingerprint, or null if what came is not hex. */
export function shortHash(sha256: string): string | null {
  const match = HEX_PREFIX.exec(sha256);
  return match ? match[0].toLowerCase() : null;
}

// ── Numbers and times, in the viewer's locale ───────────────────────

const SECONDS = new Intl.NumberFormat(undefined, { style: "unit", unit: "second", unitDisplay: "short", maximumFractionDigits: 1 });
const MINUTES = new Intl.NumberFormat(undefined, { style: "unit", unit: "minute", unitDisplay: "short", maximumFractionDigits: 1 });
const MINUTES_LONG = new Intl.NumberFormat(undefined, { style: "unit", unit: "minute", unitDisplay: "long", maximumFractionDigits: 1 });
const SIZES = (["kilobyte", "megabyte", "gigabyte"] as const).map(
  (unit) => new Intl.NumberFormat(undefined, { style: "unit", unit, unitDisplay: "short", maximumFractionDigits: 1 }),
);
const BYTES = new Intl.NumberFormat(undefined, { style: "unit", unit: "byte", unitDisplay: "short" });

/** "45 sec", "12.5 min". Rounded down, so an allowance with a second left never reads as used up. */
export function durationWords(seconds: number): string {
  if (seconds < 60) return SECONDS.format(Math.floor(seconds * 10) / 10);
  return MINUTES.format(Math.floor(seconds / 6) / 10);
}

/** How long something took: "under 0.1 sec", "3.2 sec", "2.1 min". */
export function elapsedWords(ms: number): string {
  return ms < 100 ? `under ${SECONDS.format(0.1)}` : durationWords(ms / 1000);
}

export function minutesWords(ms: number): string {
  return MINUTES_LONG.format(Math.round(ms / 6_000) / 10);
}

/** Decimal units (1 MB is 1,000,000 bytes), as Intl names them. */
export function sizeWords(bytes: number): string {
  if (bytes < 1_000) return BYTES.format(bytes);
  let value = bytes / 1_000;
  let index = 0;
  while (value >= 1_000 && index < SIZES.length - 1) {
    value /= 1_000;
    index += 1;
  }
  return SIZES[index].format(value);
}

export function timeWords(ms: number): string {
  return new Date(ms).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

/** For a `<time>` element. Undefined for a value no date can hold, where toISOString would throw. */
export function isoWords(ms: number): string | undefined {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function clockWords(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** The daily allowances renew at midnight UTC (services/agents/src/caps.ts). The next one after `at`. */
export function nextAllowanceAt(at: number): number {
  const now = new Date(at);
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
}
