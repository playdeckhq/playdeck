/**
 * The agent's activity feed, read onto its desktop.
 *
 * A turn of the agent can start in many places: a scheduled task, a mail, a message on Telegram, the chat page. The
 * API keeps what each turn did as a numbered list of events (GET /api/agent/activity?after=<cursor>&limit=<n>), and
 * the desktop reads it every few seconds. Here those events become the same reducer actions the chat stream gives
 * (lib/agent-desktop.ts), so the windows open by themselves whatever started the turn.
 *
 * Nothing here fetches or draws. The bookkeeping between two reads (the cursor, the turns being shown, the page's
 * own turns to leave out) is a `FeedBook`, and every function takes one and returns the next.
 */
import { FEED_CALL_PREFIX, type DeskAction, type FeedTurn } from "./agent-desktop";

export const ACTIVITY_PAGE_SIZE = 100;
export const POLL_EVERY_MS = 3_000;
/** While a turn runs, its terminal output comes through the feed, so it is read every second. */
export const POLL_RUNNING_MS = 1_000;
export const POLL_BACKED_OFF_MS = 15_000;
/** Errors in a row after which the desktop asks less often, so a broken API is not asked every few seconds. */
export const FAILURES_BEFORE_BACKING_OFF = 2;
/** At most this many pages are read when the desktop catches up from the start of the feed. */
export const MAX_CATCH_UP_PAGES = 20;
/**
 * A turn that has said nothing for this long is taken as over. A turn the API lost (a restart in the middle of it)
 * never sends its end, and the menu bar would otherwise say "Working" for good. A long browser task is well under it.
 */
export const TURN_GIVES_UP_MS = 15 * 60_000;
// A note is one quiet line; the start of a long mail or task is enough to say what began the turn.
const NOTE_CHARS = 240;
// Any run of spaces, tabs and line breaks: a note is one line.
const WHITE_SPACE = /\s+/g;

const ACTIVITY_TYPES = ["turn_start", "tool_call", "tool_progress", "tool_result", "turn_end"] as const;
export type ActivityType = (typeof ACTIVITY_TYPES)[number];

export interface ActivityEvent {
  id: number;
  conversation_id: string;
  surface: string;
  type: ActivityType;
  tool: string | null;
  /** The tool's arguments, as the chat stream's `tool_call_end` carries them. */
  args: unknown;
  /** The tool's answer, as the chat stream's `tool_result` carries it. */
  result: unknown;
  text: string | null;
  at: string;
}

export interface ActivityPage {
  cursor: number;
  /** Names one run of the API. A new value means its numbering started again. */
  boot: string;
  events: ActivityEvent[];
}

// ── Reading the API's answer ────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isActivityType(value: unknown): value is ActivityType {
  return ACTIVITY_TYPES.some((type) => type === value);
}

function eventOf(value: unknown): ActivityEvent | null {
  if (!isRecord(value)) return null;
  const { id, conversation_id: conversation, surface, type, tool, text, at } = value;
  if (!isCount(id) || typeof conversation !== "string" || conversation === "" || !isActivityType(type)) return null;
  return {
    id,
    conversation_id: conversation,
    surface: typeof surface === "string" ? surface : "",
    type,
    tool: typeof tool === "string" && tool !== "" ? tool : null,
    args: value.args ?? null,
    result: value.result ?? null,
    text: typeof text === "string" ? text : null,
    at: typeof at === "string" ? at : "",
  };
}

/**
 * The API's answer, checked. Throws when its shape is not the feed's at all; an event that cannot be read is left
 * out and counted in `dropped`, so one bad row does not stop the rest.
 */
export function readActivityPage(body: unknown): { page: ActivityPage; dropped: number } {
  if (!isRecord(body) || !isCount(body.cursor) || typeof body.boot !== "string" || !Array.isArray(body.events)) {
    throw new Error("The agent's activity came back in a shape this page does not know.");
  }
  const events: ActivityEvent[] = [];
  for (const item of body.events) {
    const event = eventOf(item);
    if (event !== null) events.push(event);
  }
  events.sort((a, b) => a.id - b.id);
  return { page: { cursor: body.cursor, boot: body.boot, events }, dropped: body.events.length - events.length };
}

/**
 * Reads the feed from its start: page after page until one comes back short, at most `maxPages`. If the API starts
 * again in between (its `boot` changes), the reading starts over, within the same number of pages.
 */
export async function readFromStart(
  fetchPage: (after: number) => Promise<ActivityPage>,
  maxPages: number = MAX_CATCH_UP_PAGES,
): Promise<ActivityPage> {
  let boot: string | null = null;
  let cursor = 0;
  let events: ActivityEvent[] = [];
  for (let read = 0; read < maxPages; read += 1) {
    const page = await fetchPage(cursor);
    if (boot !== null && page.boot !== boot) {
      events = [];
      cursor = 0;
      boot = null;
      continue;
    }
    boot = page.boot;
    events = [...events, ...page.events];
    const isLast = page.events.length < ACTIVITY_PAGE_SIZE || page.cursor <= cursor;
    cursor = page.cursor;
    if (isLast) break;
  }
  return { cursor, boot: boot ?? "", events };
}

// ── Words ───────────────────────────────────────────────────────────

// A Map, not an object: the surface is the API's text, and "constructor" is a key of every object.
const SURFACE_LABELS: ReadonlyMap<string, string> = new Map([
  ["web", "Chat"],
  ["schedule", "Scheduled task"],
  ["mail", "Mail"],
  ["telegram", "Telegram"],
  ["slack", "Slack"],
  ["whatsapp", "WhatsApp"],
  // A request from another agent (services/api/agent/activity.py, FROM_ANOTHER_AGENT).
  ["agent", "Another agent"],
  ["workflow", "Workflow"],
  // A workflow's test run, in which every send is held back.
  ["workflow_test", "Test run"],
]);

/** What started a turn, in words, or null for a place this build has no words for. */
export function surfaceLabel(surface: string): string | null {
  return SURFACE_LABELS.get(surface) ?? null;
}

/** The quiet line the conversation shows when a turn started elsewhere begins: "Scheduled task: water the plants". */
export function noteFor(surface: string, text: string | null): string | null {
  const label = surfaceLabel(surface);
  const oneLine = (text ?? "").replace(WHITE_SPACE, " ").trim();
  const said = oneLine.length > NOTE_CHARS ? `${oneLine.slice(0, NOTE_CHARS)}…` : oneLine;
  if (said === "") return label;
  return label === null ? said : `${label}: ${said}`;
}

/**
 * What the menu bar says while a turn runs, or null when none does. The page's own turn is plain "Working"; a turn
 * started elsewhere says where, the newest one first.
 */
export function workingPhase(isOwnBusy: boolean, feeds: readonly FeedTurn[]): string | null {
  if (isOwnBusy) return "Working";
  const newest = feeds[feeds.length - 1];
  if (newest === undefined) return null;
  const label = surfaceLabel(newest.surface);
  return label === null ? "Working" : `Working · ${label}`;
}

// ── The bookkeeping ─────────────────────────────────────────────────

interface OpenCall {
  id: string;
  tool: string;
}

interface ShownTurn {
  surface: string;
  /** Its tool calls without an answer yet, oldest first. */
  calls: OpenCall[];
  /** When this page last heard from it (the browser's clock, so the API's clock does not matter). */
  seenAt: number;
}

export interface FeedBook {
  /** The `after` of the next read. */
  cursor: number;
  boot: string | null;
  /** The newest event read in this run of the API. An event a later page repeats is not shown twice. */
  lastId: number;
  /**
   * Turns this page sent itself whose start has not come through the feed yet, by conversation. The page already
   * shows them from its own stream; the feed's copy of them is left out.
   */
  ownPending: Readonly<Record<string, number>>;
  /** Conversations whose running turn is the page's own: their events are left out until the turn ends. */
  ownRunning: readonly string[];
  /** Turns started elsewhere that are on screen and running, by conversation. */
  turns: Readonly<Record<string, ShownTurn>>;
}

export const NEW_BOOK: FeedBook = { cursor: 0, boot: null, lastId: 0, ownPending: {}, ownRunning: [], turns: {} };

export interface Step {
  book: FeedBook;
  actions: DeskAction[];
}

/** The page is about to send a turn of its own in `conversation`. */
export function ownTurnSent(book: FeedBook, conversation: string): FeedBook {
  return { ...book, ownPending: { ...book.ownPending, [conversation]: (book.ownPending[conversation] ?? 0) + 1 } };
}

function isOwn(book: FeedBook, conversation: string): boolean {
  return book.ownRunning.includes(conversation) || (book.ownPending[conversation] ?? 0) > 0;
}

function withoutTurn(turns: FeedBook["turns"], conversation: string): FeedBook["turns"] {
  const rest = { ...turns };
  delete rest[conversation];
  return rest;
}

/** Ends the turn shown for `conversation`. With nothing shown, only a reply (if there is one) is worth showing. */
function endTurn(book: FeedBook, conversation: string, reply: string | null): Step {
  const turn = book.turns[conversation];
  if (turn === undefined && (reply === null || reply.trim() === "")) return { book, actions: [] };
  const openCalls = turn === undefined ? [] : turn.calls.map((call) => call.id);
  return {
    book: { ...book, turns: withoutTurn(book.turns, conversation) },
    actions: [{ kind: "feedEnd", conversation, reply, openCalls }],
  };
}

function startTurn(book: FeedBook, event: ActivityEvent, now: number, note: string | null): Step {
  const turn: ShownTurn = { surface: event.surface, calls: [], seenAt: now };
  return {
    book: { ...book, turns: { ...book.turns, [event.conversation_id]: turn } },
    actions: [{ kind: "feedStart", conversation: event.conversation_id, surface: event.surface, note }],
  };
}

function ownTurnBegan(book: FeedBook, conversation: string): FeedBook {
  const pending = book.ownPending[conversation] ?? 0;
  const ownPending = { ...book.ownPending };
  if (pending > 1) ownPending[conversation] = pending - 1;
  else delete ownPending[conversation];
  const ownRunning = book.ownRunning.includes(conversation) ? book.ownRunning : [...book.ownRunning, conversation];
  return { ...book, ownPending, ownRunning };
}

function onTurnStart(book: FeedBook, event: ActivityEvent, now: number): Step {
  const conversation = event.conversation_id;
  if (isOwn(book, conversation)) return { book: ownTurnBegan(book, conversation), actions: [] };
  // A turn still shown in this conversation lost its end; it is over now that the next one began.
  const ended = endTurn(book, conversation, null);
  const started = startTurn(ended.book, event, now, noteFor(event.surface, event.text));
  return { book: started.book, actions: [...ended.actions, ...started.actions] };
}

function onToolCall(book: FeedBook, event: ActivityEvent, now: number): Step {
  const tool = event.tool;
  if (tool === null) return { book, actions: [] };
  const conversation = event.conversation_id;
  // A turn whose start came before this page's first read is still shown, without its note.
  const opened = book.turns[conversation] === undefined ? startTurn(book, event, now, null) : { book, actions: [] };
  const turn = opened.book.turns[conversation];
  const id = `${FEED_CALL_PREFIX}${event.id}`;
  const shown: ShownTurn = { ...turn, calls: [...turn.calls, { id, tool }], seenAt: now };
  return {
    book: { ...opened.book, turns: { ...opened.book.turns, [conversation]: shown } },
    actions: [
      ...opened.actions,
      { kind: "event", event: { type: "tool_call_start", id, name: tool, by: "agent" } },
      { kind: "event", event: { type: "tool_call_end", id, name: tool, arguments: event.args ?? {} } },
    ],
  };
}

function onToolResult(book: FeedBook, event: ActivityEvent, now: number): Step {
  const conversation = event.conversation_id;
  const turn = book.turns[conversation];
  if (turn === undefined) return { book, actions: [] };
  // The API runs one turn's tools one after another, so an answer belongs to the oldest open call of its tool.
  const index = turn.calls.findIndex((call) => call.tool === event.tool);
  const seen: ShownTurn = { ...turn, seenAt: now };
  if (index === -1) return { book: { ...book, turns: { ...book.turns, [conversation]: seen } }, actions: [] };
  const call = turn.calls[index];
  const shown: ShownTurn = { ...seen, calls: turn.calls.filter((_, at) => at !== index) };
  return {
    book: { ...book, turns: { ...book.turns, [conversation]: shown } },
    actions: [{ kind: "event", event: { type: "tool_result", id: call.id, name: call.tool, result: event.result ?? {} } }],
  };
}

function streamOf(args: unknown): string {
  const stream = isRecord(args) ? args.stream_id : null;
  return typeof stream === "string" ? stream : "";
}

/**
 * Output of a command while it runs (services/api: `run_command` polls the computer and records what it printed).
 * It goes to the terminal as it comes, with no typing; the command's own answer later replaces it with the whole
 * output. The page's own turn shows its tool calls from its own stream, so its output carries no call id here and
 * goes to the command the page itself shows running.
 */
function onToolProgress(book: FeedBook, event: ActivityEvent, now: number): Step {
  const text = event.text ?? "";
  if (event.tool !== "run_command" || text === "") return { book, actions: [] };
  const conversation = event.conversation_id;
  const stream = streamOf(event.args);
  const progress = (id: string): DeskAction => ({ kind: "event", event: { type: "tool_progress", id, name: "run_command", stream, text } });
  if (isOwn(book, conversation)) return { book, actions: [progress("")] };
  const turn = book.turns[conversation];
  if (turn === undefined) return { book, actions: [] };
  const seen: FeedBook = { ...book, turns: { ...book.turns, [conversation]: { ...turn, seenAt: now } } };
  // The oldest open command of the turn, the same one its answer will go to (onToolResult).
  const call = turn.calls.find((open) => open.tool === "run_command");
  return { book: seen, actions: call === undefined ? [] : [progress(call.id)] };
}

/** One event of the feed, read onto the desktop. The page's own turns give no actions, but for their live output. */
export function readEvent(book: FeedBook, event: ActivityEvent, now: number): Step {
  const conversation = event.conversation_id;
  if (event.type === "turn_start") return onTurnStart(book, event, now);
  if (event.type === "turn_end") {
    if (!isOwn(book, conversation)) return endTurn(book, conversation, event.text);
    return { book: { ...book, ownRunning: book.ownRunning.filter((item) => item !== conversation) }, actions: [] };
  }
  if (event.type === "tool_progress") return onToolProgress(book, event, now);
  if (isOwn(book, conversation)) return { book, actions: [] };
  return event.type === "tool_call" ? onToolCall(book, event, now) : onToolResult(book, event, now);
}

function readAll(book: FeedBook, events: readonly ActivityEvent[], now: number): Step {
  let next = book;
  const actions: DeskAction[] = [];
  for (const event of events) {
    if (event.id <= next.lastId) continue;
    const step = readEvent(next, event, now);
    next = { ...step.book, lastId: event.id };
    actions.push(...step.actions);
  }
  return { book: next, actions };
}

/** True when the API started again since the last read: its numbering is new, and the cursor means nothing. */
export function isRestart(book: FeedBook, page: ActivityPage): boolean {
  return book.boot !== null && page.boot !== book.boot;
}

/** A page read while the desktop is open: every event in it is shown, as it happened. */
export function takePage(book: FeedBook, page: ActivityPage, now: number): Step {
  const step = readAll(book, page.events, now);
  return { book: { ...step.book, cursor: Math.max(step.book.cursor, page.cursor), boot: page.boot }, actions: step.actions };
}

/** After the API started again: the turns on screen ended with it, and the feed is read from its start. */
export function afterRestart(book: FeedBook): Step {
  const actions: DeskAction[] = Object.entries(book.turns).map(([conversation, turn]) => ({
    kind: "feedEnd",
    conversation,
    reply: null,
    openCalls: turn.calls.map((call) => call.id),
  }));
  return { book: { ...book, cursor: 0, boot: null, lastId: 0, ownRunning: [], turns: {} }, actions };
}

/**
 * How long to wait before the next read: longer after errors in a row, a second while any turn runs (the page's own,
 * or one started elsewhere that is on screen), and a few seconds otherwise.
 */
export function pollDelay(book: FeedBook, isOwnBusy: boolean, failures: number): number {
  if (failures >= FAILURES_BEFORE_BACKING_OFF) return POLL_BACKED_OFF_MS;
  return isOwnBusy || Object.keys(book.turns).length > 0 ? POLL_RUNNING_MS : POLL_EVERY_MS;
}

/** Turns that have said nothing for too long are ended, so none is shown as running for good. */
export function endQuietTurns(book: FeedBook, now: number): Step {
  let next = book;
  const actions: DeskAction[] = [];
  for (const [conversation, turn] of Object.entries(book.turns)) {
    if (now - turn.seenAt <= TURN_GIVES_UP_MS) continue;
    const step = endTurn(next, conversation, null);
    next = step.book;
    actions.push(...step.actions);
  }
  return { book: next, actions };
}

// ── Catching up after a reload ──────────────────────────────────────

interface TurnSpan {
  conversation: string;
  events: ActivityEvent[];
  ended: boolean;
  /** A later turn began in its conversation before it ended: it will never end. */
  abandoned: boolean;
  /** The id of its last event, which orders finished turns by when they finished. */
  lastId: number;
}

/** The events cut into turns: from a start to its end, per conversation. Events before any start make a turn too. */
export function turnsOf(events: readonly ActivityEvent[]): TurnSpan[] {
  const spans: TurnSpan[] = [];
  const open = new Map<string, TurnSpan>();
  for (const event of events) {
    const conversation = event.conversation_id;
    let span = open.get(conversation);
    if (event.type === "turn_start" || span === undefined) {
      if (span !== undefined) span.abandoned = true;
      span = { conversation, events: [], ended: false, abandoned: false, lastId: event.id };
      spans.push(span);
      open.set(conversation, span);
    }
    span.events.push(event);
    span.lastId = event.id;
    if (event.type === "turn_end") {
      span.ended = true;
      open.delete(conversation);
    }
  }
  return spans;
}

function isRecent(span: TurnSpan, now: number): boolean {
  const at = Date.parse(span.events[span.events.length - 1].at);
  return Number.isFinite(at) && now - at <= TURN_GIVES_UP_MS;
}

/**
 * The feed read from its start, as the desktop first shows it: only the last turn that finished, so a reload does not
 * leave the desktop empty, and any turn running now. Older turns are left out. The page's own turns are read only for
 * the bookkeeping. All of it lands in one go, so windows show where each turn ended, with nothing typed out.
 */
export function catchUp(book: FeedBook, read: ActivityPage, now: number): Step {
  const spans = turnsOf(read.events);
  const own = spans.filter((span) => isOwn(book, span.conversation));
  const others = spans.filter((span) => !isOwn(book, span.conversation));
  const finished = others.filter((span) => span.ended).sort((a, b) => a.lastId - b.lastId);
  const lastFinished = finished[finished.length - 1];
  const running = others.filter((span) => !span.ended && !span.abandoned && isRecent(span, now));
  const kept = [...own, ...running, ...(lastFinished === undefined ? [] : [lastFinished])];
  const events = kept.flatMap((span) => span.events).sort((a, b) => a.id - b.id);
  const step = readAll({ ...book, lastId: 0, turns: {} }, events, now);
  const lastId = read.events.reduce((newest, event) => Math.max(newest, event.id), 0);
  return { book: { ...step.book, cursor: read.cursor, boot: read.boot, lastId }, actions: step.actions };
}
