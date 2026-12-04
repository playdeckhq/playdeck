/**
 * The agent's desktop: what is on its screen, worked out from the tool events of a chat turn.
 *
 * Nothing here draws or fetches. `deskReducer` takes the events the API streams while the agent works
 * (services/api/agent/orchestrator.py sends `tool_call_start`, `tool_call_end`, `tool_result`, `text`, `done`) and
 * keeps the state the windows show: which apps are open, what the terminal ran, which folder Files has open, the
 * page the browser read and the mail that waits for the owner's yes. The same reducer plays a recording.
 *
 * The owner can also use the computer directly (a command typed in the terminal, a folder opened in Files). Those
 * arrive here as the same three tool events, marked `by: "you"`, so one path draws both.
 */

export const DESK_APPS = ["chat", "terminal", "files", "browser", "mail", "schedules", "record"] as const;
export type DeskApp = (typeof DESK_APPS)[number];

/** The agent's tools that show on the desktop, and the app each one opens (names from services/api/mcp/tools). */
const TOOL_APP: Readonly<Record<string, DeskApp>> = {
  run_command: "terminal",
  list_files: "files",
  read_file: "files",
  write_file: "files",
  browser_open: "browser",
  browser_act: "browser",
  browser_close: "browser",
  read_agent_mail: "mail",
  send_agent_mail: "mail",
};

export function appOfTool(tool: string): DeskApp | null {
  return TOOL_APP[tool] ?? null;
}

/** One event of the chat stream. Only `type` is certain; every other field is read with a check. */
export interface StreamEvent {
  type: string;
  [field: string]: unknown;
}

/** A real turn with an agent, kept as the events the API streamed and when each one came. */
export interface DeskRecording {
  agent: string;
  /** The day it was recorded, as it is shown. */
  recordedOn: string;
  /** What the owner asked. */
  asked: string;
  /** `at` is milliseconds from the start of the turn. */
  events: { at: number; event: StreamEvent }[];
}

export type RunState = "typing" | "running" | "done" | "refused" | "failed";

export interface TerminalRun {
  id: string;
  /** Who typed it: the agent in a turn, or the owner at the prompt. */
  by: "agent" | "you";
  cmd: string;
  state: RunState;
  exitCode: number | null;
  ms: number | null;
  stdout: string;
  stderr: string;
  /** The output was longer than the agent was shown. */
  cut: boolean;
  /** Why nothing ran, in the API's words. */
  note: string | null;
}

export interface FileRow {
  name: string;
  kind: "folder" | "file" | "link";
  bytes: number;
  changed: string;
}

export interface FilesView {
  path: string;
  state: "idle" | "loading" | "listed" | "failed";
  rows: FileRow[];
  /** The listing as the computer printed it, shown when no line of it could be read as a row. */
  raw: string;
  note: string | null;
  opened: { path: string; text: string; cut: boolean; wrote: boolean } | null;
}

export interface BrowserView {
  url: string;
  title: string;
  text: string;
  cut: boolean;
  /** Links, buttons and fields the page offered. */
  elements: number;
  state: "loading" | "read" | "waiting" | "refused" | "closed";
  note: string | null;
}

export interface MailDraft {
  /** The tool call that staged it. */
  id: string;
  approvalId: string | null;
  to: string;
  subject: string;
  body: string;
  summary: string;
  state: "writing" | "waiting" | "sent" | "declined" | "refused";
  note: string | null;
}

/** One line of the conversation between the owner and the agent in this visit. */
export interface ChatLine {
  from: "you" | "agent";
  text: string;
}

export interface DeskState {
  /** Open apps, back to front: the last one is the window in front. */
  open: DeskApp[];
  /** Open apps whose window is put away in the dock. */
  minimised: DeskApp[];
  thread: ChatLine[];
  runs: TerminalRun[];
  files: FilesView;
  browser: BrowserView | null;
  drafts: MailDraft[];
  /** What the agent has said in this turn so far. */
  said: string;
  busy: boolean;
  error: string | null;
  /** Tool calls that have started and not answered yet, by call id. */
  calls: Record<string, { tool: string; args: Record<string, unknown> }>;
}

export const EMPTY_FILES: FilesView = { path: "/workspace", state: "idle", rows: [], raw: "", note: null, opened: null };

export const EMPTY_DESK: DeskState = {
  open: [],
  minimised: [],
  thread: [],
  runs: [],
  files: EMPTY_FILES,
  browser: null,
  drafts: [],
  said: "",
  busy: false,
  error: null,
  calls: {},
};

export type DeskAction =
  | { kind: "event"; event: StreamEvent }
  | { kind: "asked"; message?: string }
  | { kind: "failed"; message: string }
  | { kind: "open"; app: DeskApp }
  | { kind: "close"; app: DeskApp }
  | { kind: "minimise"; app: DeskApp }
  | { kind: "draft"; id: string; state: MailDraft["state"]; note?: string }
  | { kind: "reset" };

// A terminal that kept every run of a long day would grow without end; the oldest runs leave first.
const MAX_RUNS = 40;
// One command's output as kept on screen. The API already cuts what the agent reads; this bounds the page.
const MAX_OUTPUT_CHARS = 20_000;

// ── Reading untyped values ──────────────────────────────────────────

function record(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    // A tool result can arrive as JSON text. Text that is not JSON is a plain answer and carries no fields.
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function whole(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function capped(value: string): { text: string; cut: boolean } {
  return value.length > MAX_OUTPUT_CHARS ? { text: value.slice(0, MAX_OUTPUT_CHARS), cut: true } : { text: value, cut: false };
}

/** Why a tool did nothing, or null when it did its work. `refused` marks a no from a rule, a level or Stop now. */
function failureOf(result: Record<string, unknown>): { note: string; refused: boolean } | null {
  if (result.status !== "error" && typeof result.error !== "string") return null;
  const note = text(result.error_message) || text(result.message) || text(result.error) || "It did not work.";
  return { note, refused: result.refused === true || result.error === "refused" || result.error === "level" };
}

// ── `ls -la` ────────────────────────────────────────────────────────

// One line of `ls -la`: type letter, nine permission letters, an optional ACL mark, link count, owner, group, size
// in bytes, the three date fields, then the name (which may hold spaces, and for a link " -> target").
const LS_LINE = /^([-dlbcps])[-rwxsStT]{9}[.+@]?\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\S+\s+\S+\s+\S+)\s+(.+)$/;

export function parseListing(printed: string): FileRow[] {
  const rows: FileRow[] = [];
  for (const line of printed.split("\n")) {
    const match = LS_LINE.exec(line.trimEnd());
    if (!match) continue;
    const [, type, bytes, changed, rest] = match;
    const name = type === "l" ? rest.split(" -> ")[0] : rest;
    if (name === "." || name === "..") continue;
    rows.push({ name, kind: type === "d" ? "folder" : type === "l" ? "link" : "file", bytes: Number(bytes), changed });
  }
  // Folders first, then by name, the way a file window lists them.
  return rows.sort((a, b) => Number(b.kind === "folder") - Number(a.kind === "folder") || a.name.localeCompare(b.name));
}

// ── The reducer ─────────────────────────────────────────────────────

function front(open: DeskApp[], app: DeskApp): DeskApp[] {
  return open[open.length - 1] === app ? open : [...open.filter((item) => item !== app), app];
}

/** The app's window on screen and in front: opened if it was closed, taken out of the dock if it was put away. */
function shown(state: DeskState, app: DeskApp): Pick<DeskState, "open" | "minimised"> {
  return { open: front(state.open, app), minimised: state.minimised.filter((item) => item !== app) };
}

function started(state: DeskState, id: string, tool: string, by: TerminalRun["by"]): DeskState {
  const app = appOfTool(tool);
  if (app === null) return state;
  const next: DeskState = { ...state, ...shown(state, app), calls: { ...state.calls, [id]: { tool, args: {} } } };
  if (tool === "run_command") {
    const run: TerminalRun = { id, by, cmd: "", state: "typing", exitCode: null, ms: null, stdout: "", stderr: "", cut: false, note: null };
    next.runs = [...state.runs, run].slice(-MAX_RUNS);
  }
  if (tool === "send_agent_mail") {
    const draft: MailDraft = { id, approvalId: null, to: "", subject: "", body: "", summary: "", state: "writing", note: null };
    next.drafts = [...state.drafts, draft];
  }
  return next;
}

function argued(state: DeskState, id: string, args: Record<string, unknown>): DeskState {
  const call = state.calls[id];
  if (call === undefined) return state;
  const next: DeskState = { ...state, calls: { ...state.calls, [id]: { ...call, args } } };
  switch (call.tool) {
    case "run_command":
      next.runs = state.runs.map((run) => (run.id === id ? { ...run, cmd: text(args.cmd), state: "running" } : run));
      break;
    case "list_files":
      next.files = { ...state.files, path: text(args.path) || "/workspace", state: "loading", note: null };
      break;
    case "read_file":
    case "write_file":
      next.files = { ...state.files, opened: { path: text(args.path), text: text(args.content), cut: false, wrote: call.tool === "write_file" } };
      break;
    case "browser_open":
      // A call with no address asks about a step that waits for the owner; the page on screen stays.
      if (text(args.url) !== "") next.browser = { url: text(args.url), title: "", text: "", cut: false, elements: 0, state: "loading", note: null };
      break;
    case "send_agent_mail":
      next.drafts = state.drafts.map((draft) =>
        draft.id === id ? { ...draft, to: text(args.to), subject: text(args.subject), body: text(args.body) } : draft,
      );
      break;
  }
  return next;
}

function ranCommand(run: TerminalRun, result: Record<string, unknown>): TerminalRun {
  const failure = failureOf(result);
  if (failure !== null) return { ...run, state: failure.refused ? "refused" : "failed", note: failure.note };
  const output = record(result.output);
  const out = capped(text(output.stdout));
  const err = capped(text(output.stderr));
  return {
    ...run,
    state: "done",
    exitCode: whole(result.exit_code),
    ms: whole(result.ms),
    stdout: out.text,
    stderr: err.text,
    cut: out.cut || err.cut || output.stdout_truncated === true || output.stderr_truncated === true,
    note: result.time_limit_hit === true ? "Stopped at its time limit." : null,
  };
}

function listedFiles(files: FilesView, result: Record<string, unknown>): FilesView {
  const failure = failureOf(result);
  if (failure !== null) return { ...files, state: "failed", note: failure.note };
  const printed = text(record(result.output).stdout);
  const problem = whole(result.exit_code) === 0 ? null : text(record(result.output).stderr).trim() || "The folder could not be listed.";
  return { ...files, path: text(result.path) || files.path, state: problem === null ? "listed" : "failed", rows: parseListing(printed), raw: printed, note: problem };
}

function openedFile(files: FilesView, tool: string, result: Record<string, unknown>): FilesView {
  const opened = files.opened;
  if (opened === null) return files;
  const failure = failureOf(result);
  if (failure !== null) return { ...files, opened: null, note: failure.note };
  const output = record(result.output);
  if (whole(result.exit_code) !== 0) return { ...files, opened: null, note: text(output.stderr).trim() || "The file could not be opened." };
  const path = text(result.path) || opened.path;
  // A write shows the text that was sent; a read shows what the computer printed.
  if (tool === "write_file") return { ...files, note: null, opened: { ...opened, path } };
  const read = capped(text(output.stdout));
  return { ...files, note: null, opened: { path, text: read.text, cut: read.cut || output.stdout_truncated === true, wrote: false } };
}

function browsed(browser: BrowserView | null, tool: string, result: Record<string, unknown>): BrowserView | null {
  if (tool === "browser_close") return browser === null ? null : { ...browser, state: "closed" };
  const view: BrowserView = browser ?? { url: "", title: "", text: "", cut: false, elements: 0, state: "loading", note: null };
  const failure = failureOf(result);
  if (failure !== null) return { ...view, state: "refused", note: failure.note };
  if (result.status === "queued_for_approval" || result.status === "waiting") {
    return { ...view, state: "waiting", note: text(result.summary) || text(result.message) || "This step waits for your yes." };
  }
  const page = record(result.page);
  if (Object.keys(page).length === 0) return view;
  const read = capped(text(page.text));
  return {
    url: text(page.url) || view.url,
    title: text(page.title),
    text: read.text,
    cut: read.cut || page.text_truncated === true,
    elements: Array.isArray(page.elements) ? page.elements.length : 0,
    state: "read",
    note: null,
  };
}

function staged(draft: MailDraft, result: Record<string, unknown>): MailDraft {
  const failure = failureOf(result);
  if (failure !== null) return { ...draft, state: "refused", note: failure.note };
  if (result.status === "queued_for_approval") {
    return { ...draft, state: "waiting", approvalId: text(result.approval_id) || null, summary: text(result.summary) };
  }
  if (result.sent === true) return { ...draft, state: "sent" };
  return draft;
}

function answered(state: DeskState, id: string, result: Record<string, unknown>): DeskState {
  const call = state.calls[id];
  if (call === undefined) return state;
  const calls = { ...state.calls };
  delete calls[id];
  const next: DeskState = { ...state, calls };
  switch (call.tool) {
    case "run_command":
      next.runs = state.runs.map((run) => (run.id === id ? ranCommand(run, result) : run));
      break;
    case "list_files":
      next.files = listedFiles(state.files, result);
      break;
    case "read_file":
    case "write_file":
      next.files = openedFile(state.files, call.tool, result);
      break;
    case "browser_open":
    case "browser_act":
    case "browser_close":
      next.browser = browsed(state.browser, call.tool, result);
      break;
    case "send_agent_mail":
      next.drafts = state.drafts.map((draft) => (draft.id === id ? staged(draft, result) : draft));
      break;
  }
  return next;
}

// The API can leave its own summary tags in the final reply; they are for the record, not for the reader.
const SUMMARY_TAGS = /<action_summary>[\s\S]*?<\/action_summary>/gi;

// The computer words its refusals for the agent ("your principal pressed Stop now"). When the owner used the
// computer themselves, these would tell them about a third person who is them.
const REFUSALS_IN_OWNER_WORDS: Readonly<Record<string, string>> = {
  stopped: "You pressed Stop now, so the computer runs nothing until you press Resume.",
  level: "Your agent's computer needs an owner verified on Concordium, so nothing was run. Verify under Settings first.",
  no_agent: "You have no agent with its own computer yet, so nothing was run.",
};

/** A computer tool's answer to something the owner did themselves, with a refusal said to them and not about them. */
export function inOwnerWords(result: Record<string, unknown>): Record<string, unknown> {
  const words = result.status === "error" && typeof result.error === "string" ? REFUSALS_IN_OWNER_WORDS[result.error] : undefined;
  return words === undefined ? result : { ...result, error_message: words };
}

const SUMMARY_OPEN = "<action_summary";

/** What the agent has said so far in a running turn, without the summary block, also while that block is still arriving. */
export function spokenSoFar(said: string): string {
  const at = said.indexOf(SUMMARY_OPEN);
  if (at !== -1) return said.slice(0, at).trimEnd();
  // The tag itself arrives in pieces, so a tail that could be its start is held back until it is known.
  const tail = said.lastIndexOf("<");
  if (tail !== -1 && SUMMARY_OPEN.startsWith(said.slice(tail))) return said.slice(0, tail).trimEnd();
  return said;
}

function onEvent(state: DeskState, event: StreamEvent): DeskState {
  const id = text(event.id);
  switch (event.type) {
    case "tool_call_start":
      return started(state, id, text(event.name), event.by === "you" ? "you" : "agent");
    case "tool_call_end":
      return argued(state, id, record(event.arguments));
    case "tool_result":
      return answered(state, id, record(event.result));
    case "text":
      return { ...state, said: state.said + text(event.delta) };
    case "text_to_thinking":
      // What was said before a tool call was the agent thinking aloud, not its answer.
      return { ...state, said: "" };
    case "error":
      return { ...state, busy: false, calls: {}, error: text(event.message) || "The answer broke off. Try again." };
    case "done": {
      // A second `done` for a turn that already ended (the stream closing after its last event) adds nothing.
      if (!state.busy) return state;
      const reply = typeof event.reply === "string" ? event.reply.replace(SUMMARY_TAGS, "").trim() : state.said.trim();
      const thread = reply === "" ? state.thread : [...state.thread, { from: "agent" as const, text: reply }];
      return { ...state, busy: false, calls: {}, said: reply, thread };
    }
    default:
      return state;
  }
}

export function deskReducer(state: DeskState, action: DeskAction): DeskState {
  switch (action.kind) {
    case "event":
      return onEvent(state, action.event);
    case "asked": {
      const thread = action.message ? [...state.thread, { from: "you" as const, text: action.message }] : state.thread;
      return { ...state, busy: true, said: "", error: null, thread };
    }
    case "failed":
      return { ...state, busy: false, calls: {}, error: action.message };
    case "open":
      return { ...state, ...shown(state, action.app) };
    case "close":
      return {
        ...state,
        open: state.open.filter((app) => app !== action.app),
        minimised: state.minimised.filter((app) => app !== action.app),
      };
    case "minimise":
      if (!state.open.includes(action.app) || state.minimised.includes(action.app)) return state;
      return { ...state, minimised: [...state.minimised, action.app] };
    case "draft":
      return {
        ...state,
        drafts: state.drafts.map((draft) => (draft.id === action.id ? { ...draft, state: action.state, note: action.note ?? null } : draft)),
      };
    case "reset":
      return EMPTY_DESK;
  }
}

// ── Words ───────────────────────────────────────────────────────────

export const APP_NAMES: Readonly<Record<DeskApp, string>> = {
  chat: "Chat",
  terminal: "Terminal",
  files: "Files",
  browser: "Browser",
  mail: "Mail",
  schedules: "Schedules",
  record: "Record",
};

/** How long a command took, as a person reads it. */
/** The window in front: the last open app that is not put away in the dock. */
export function frontApp(state: Pick<DeskState, "open" | "minimised">): DeskApp | null {
  for (let index = state.open.length - 1; index >= 0; index -= 1) {
    if (!state.minimised.includes(state.open[index])) return state.open[index];
  }
  return null;
}

export function tookWords(ms: number | null): string {
  if (ms === null) return "";
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

export function sizeWords(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
