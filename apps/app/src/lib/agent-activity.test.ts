import assert from "node:assert/strict";
import test from "node:test";

import {
  ACTIVITY_PAGE_SIZE,
  NEW_BOOK,
  POLL_BACKED_OFF_MS,
  POLL_EVERY_MS,
  POLL_RUNNING_MS,
  TURN_GIVES_UP_MS,
  afterRestart,
  catchUp,
  endQuietTurns,
  isRestart,
  noteFor,
  ownTurnSent,
  pollDelay,
  readActivityPage,
  readFromStart,
  surfaceLabel,
  takePage,
  turnsOf,
  workingPhase,
  type ActivityEvent,
  type ActivityPage,
} from "./agent-activity";
import { EMPTY_DESK, deskClockWords, deskReducer, folderOf, type DeskAction, type DeskState } from "./agent-desktop";

const NOW = Date.parse("2026-12-08T10:00:00Z");
const AT = "2026-12-08T09:59:00Z";

let nextId = 0;
function ev(conversation: string, type: ActivityEvent["type"], more: Partial<ActivityEvent> = {}): ActivityEvent {
  nextId += 1;
  return { id: nextId, conversation_id: conversation, surface: "schedule", type, tool: null, args: null, result: null, text: null, at: AT, ...more };
}

function page(events: ActivityEvent[], boot = "b1"): ActivityPage {
  return { cursor: events.reduce((top, event) => Math.max(top, event.id), 0), boot, events };
}

function desk(actions: DeskAction[], from: DeskState = EMPTY_DESK): DeskState {
  return actions.reduce(deskReducer, from);
}

const RAN = { status: "done", exit_code: 0, ms: 9, output: { stdout: "hi\n", stderr: "" } };

/** A whole scheduled turn that ran one command. */
function commandTurn(conversation: string, task: string, reply: string): ActivityEvent[] {
  return [
    ev(conversation, "turn_start", { text: task }),
    ev(conversation, "tool_call", { tool: "run_command", args: { cmd: "echo hi" } }),
    ev(conversation, "tool_result", { tool: "run_command", result: RAN }),
    ev(conversation, "turn_end", { text: reply }),
  ];
}

// ── Reading the API's answer ──

test("an answer is read, its events put in order, and an unreadable event left out and counted", () => {
  const { page: read, dropped } = readActivityPage({
    cursor: 7,
    boot: "b1",
    events: [
      { id: 7, conversation_id: "c", surface: "mail", type: "turn_end", tool: null, args: null, result: null, text: "Done.", at: AT },
      { id: 6, conversation_id: "c", surface: "mail", type: "turn_start", tool: null, args: null, result: null, text: "Invoice", at: AT },
      { id: 5, conversation_id: "c", type: "something_new" },
      "not an event",
    ],
  });
  assert.equal(dropped, 2);
  assert.deepEqual(
    read.events.map((event) => [event.id, event.type]),
    [
      [6, "turn_start"],
      [7, "turn_end"],
    ],
  );
  assert.equal(read.cursor, 7);
});

test("an answer that is not the feed's shape is refused", () => {
  assert.throws(() => readActivityPage({ detail: "Not Found" }));
  assert.throws(() => readActivityPage({ cursor: -1, boot: "b", events: [] }));
  assert.throws(() => readActivityPage(null));
});

test("reading from the start follows full pages, and starts over when the API restarted in between", async () => {
  const full = (from: number, boot: string): ActivityPage => {
    const events = Array.from({ length: ACTIVITY_PAGE_SIZE }, (_, index) => ({ ...ev("c", "tool_call", { tool: "list_files" }), id: from + index + 1 }));
    return { cursor: from + ACTIVITY_PAGE_SIZE, boot, events };
  };
  const asked: number[] = [];
  const answers = [full(0, "old"), full(100, "new"), full(0, "new"), { cursor: 103, boot: "new", events: [{ ...ev("c", "turn_end"), id: 103 }] }];
  const read = await readFromStart(async (after) => {
    asked.push(after);
    const answer = answers.shift();
    if (answer === undefined) throw new Error("asked once too often");
    return answer;
  });
  // The second page came from a new boot, so the reading began again from 0.
  assert.deepEqual(asked, [0, 100, 0, 100]);
  assert.equal(read.boot, "new");
  assert.equal(read.cursor, 103);
  assert.equal(read.events.length, ACTIVITY_PAGE_SIZE + 1);
});

test("reading from the start stops at its page limit", async () => {
  let calls = 0;
  const read = await readFromStart(async (after) => {
    calls += 1;
    const events = Array.from({ length: ACTIVITY_PAGE_SIZE }, (_, index) => ({ ...ev("c", "tool_call", { tool: "list_files" }), id: after + index + 1 }));
    return { cursor: after + ACTIVITY_PAGE_SIZE, boot: "b", events };
  }, 3);
  assert.equal(calls, 3);
  assert.equal(read.cursor, 3 * ACTIVITY_PAGE_SIZE);
});

// ── Words ──

test("each place a turn starts has its label, and an unknown one has none", () => {
  assert.equal(surfaceLabel("schedule"), "Scheduled task");
  assert.equal(surfaceLabel("mail"), "Mail");
  assert.equal(surfaceLabel("telegram"), "Telegram");
  assert.equal(surfaceLabel("web"), "Chat");
  assert.equal(surfaceLabel("agent"), "Another agent");
  assert.equal(surfaceLabel("constructor"), null);
  assert.equal(surfaceLabel("pager"), null);
});

test("a note says what started the turn on one line, cut when long", () => {
  assert.equal(noteFor("schedule", "Water\n\nthe plants"), "Scheduled task: Water the plants");
  assert.equal(noteFor("pager", "Hello"), "Hello");
  assert.equal(noteFor("mail", null), "Mail");
  assert.equal(noteFor("pager", "  "), null);
  const long = noteFor("mail", "x".repeat(500));
  assert.ok(long !== null && long.endsWith("…") && long.length < 260);
});

test("the menu bar says Working, and where a turn started elsewhere came from", () => {
  assert.equal(workingPhase(false, []), null);
  assert.equal(workingPhase(true, []), "Working");
  assert.equal(workingPhase(true, [{ conversation: "c", surface: "mail" }]), "Working");
  assert.equal(workingPhase(false, [{ conversation: "a", surface: "mail" }, { conversation: "b", surface: "schedule" }]), "Working · Scheduled task");
  assert.equal(workingPhase(false, [{ conversation: "a", surface: "pager" }]), "Working");
});

// ── The page's own turns ──

test("the page's own turn is left out of the feed, whole, and the next turn elsewhere is shown", () => {
  const book = ownTurnSent(NEW_BOOK, "mine");
  const own = takePage(book, page([...commandTurn("mine", "Which Python?", "3.12"), ...commandTurn("sched", "Daily report", "Sent.")]), NOW);
  const kinds = own.actions.map((action) => (action.kind === "event" ? action.event.type : action.kind));
  assert.deepEqual(kinds, ["feedStart", "tool_call_start", "tool_call_end", "tool_result", "feedEnd"]);
  assert.ok(own.actions.every((action) => action.kind !== "feedStart" || action.conversation === "sched"));
  assert.deepEqual(own.book.ownPending, {});
  assert.deepEqual(own.book.ownRunning, []);
});

test("while the page's own turn runs, its events are left out even when they arrive before its start was seen", () => {
  const book = ownTurnSent(NEW_BOOK, "mine");
  const step = takePage(book, page([ev("mine", "tool_call", { tool: "run_command", args: { cmd: "ls" } })]), NOW);
  assert.deepEqual(step.actions, []);
});

test("a later turn in the page's conversation that the page did not send is shown", () => {
  const first = takePage(ownTurnSent(NEW_BOOK, "mine"), page(commandTurn("mine", "One", "1")), NOW);
  const second = takePage(first.book, page(commandTurn("mine", "Two, from the chat page", "2")), NOW);
  assert.equal(second.actions[0].kind, "feedStart");
});

// ── Restarts ──

test("a new boot is a restart: the cursor goes back to 0 and the turns on screen end", () => {
  const running = takePage(NEW_BOOK, page([ev("s", "turn_start", { text: "Task" }), ev("s", "tool_call", { tool: "run_command", args: { cmd: "sleep 60" } })], "b1"), NOW);
  assert.equal(isRestart(running.book, page([], "b1")), false);
  assert.equal(isRestart(running.book, page([], "b2")), true);
  assert.equal(isRestart(NEW_BOOK, page([], "b2")), false);

  const after = afterRestart(running.book);
  assert.equal(after.book.cursor, 0);
  assert.equal(after.book.boot, null);
  assert.deepEqual(after.book.turns, {});
  assert.equal(after.actions.length, 1);
  const end = after.actions[0];
  assert.ok(end.kind === "feedEnd" && end.openCalls.length === 1);

  const state = desk([...running.actions, ...after.actions], { ...EMPTY_DESK, busy: false });
  assert.deepEqual(state.feeds, []);
  // The command that never answered no longer holds the terminal.
  assert.equal(state.runs[0].state, "failed");
  assert.deepEqual(state.calls, {});
});

test("an event a later page repeats is not shown twice", () => {
  const events = commandTurn("s", "Task", "Done.");
  const first = takePage(NEW_BOOK, page(events.slice(0, 2)), NOW);
  const again = takePage(first.book, page(events.slice(1)), NOW);
  const starts = again.actions.filter((action) => action.kind === "event" && action.event.type === "tool_call_start");
  assert.equal(starts.length, 0);
  assert.equal(again.actions.length, 2);
});

test("a turn that went quiet for too long is ended", () => {
  const running = takePage(NEW_BOOK, page([ev("s", "turn_start")]), NOW);
  assert.deepEqual(endQuietTurns(running.book, NOW + TURN_GIVES_UP_MS).actions, []);
  const ended = endQuietTurns(running.book, NOW + TURN_GIVES_UP_MS + 1);
  assert.equal(ended.actions[0].kind, "feedEnd");
  assert.deepEqual(ended.book.turns, {});
});

// ── After a reload ──

test("turns are cut from start to end per conversation; an unfinished one before a new start is abandoned", () => {
  const spans = turnsOf([ev("a", "turn_start"), ev("b", "tool_call", { tool: "list_files" }), ev("a", "turn_start"), ev("a", "turn_end")]);
  assert.deepEqual(
    spans.map((span) => [span.conversation, span.ended, span.abandoned, span.events.length]),
    [
      ["a", false, true, 1],
      ["b", false, false, 1],
      ["a", true, false, 2],
    ],
  );
});

test("a reload shows only the last turn that finished, and a turn running now", () => {
  const older = commandTurn("old", "Old task", "Old reply");
  const last = commandTurn("mail1", "Invoice from Acme", "Filed it.").map((event) => ({ ...event, surface: "mail" }));
  const runningNow = [ev("live", "turn_start", { text: "Now" }), ev("live", "tool_call", { tool: "browser_open", args: { url: "https://example.com" } })];
  const stale = [ev("dead", "turn_start", { text: "Lost", at: "2026-12-08T08:00:00Z" })];
  const step = catchUp(NEW_BOOK, page([...older, ...stale, ...last, ...runningNow]), NOW);

  const started = step.actions.flatMap((action) => (action.kind === "feedStart" ? [action.conversation] : []));
  assert.deepEqual(started, ["mail1", "live"]);
  assert.deepEqual(Object.keys(step.book.turns), ["live"]);
  // The cursor moves past everything read, left-out turns too.
  assert.equal(step.book.cursor, Math.max(...[...older, ...stale, ...last, ...runningNow].map((event) => event.id)));

  const state = desk(step.actions, { ...EMPTY_DESK, open: ["chat"] });
  assert.deepEqual(
    state.thread.map((line) => [line.from, line.text]),
    [
      ["note", "Mail: Invoice from Acme"],
      ["agent", "Filed it."],
      ["note", "Scheduled task: Now"],
    ],
  );
  // The replayed command is over when the terminal first sees it, so it is drawn whole, not typed out.
  assert.equal(state.runs.length, 1);
  assert.equal(state.runs[0].state, "done");
  assert.deepEqual(state.feeds, [{ conversation: "live", surface: "schedule" }]);
  assert.equal(state.browser?.state, "loading");
});

test("a reload with no finished turn shows nothing", () => {
  const step = catchUp(NEW_BOOK, page([]), NOW);
  assert.deepEqual(step.actions, []);
});

// ── Each tool onto the desktop ──

function oneCall(tool: string, args: unknown, result: unknown): DeskState {
  const step = takePage(NEW_BOOK, page([ev("s", "turn_start", { text: "Task" }), ev("s", "tool_call", { tool, args }), ev("s", "tool_result", { tool, result })]), NOW);
  return desk(step.actions);
}

test("a command opens the terminal with what it printed", () => {
  const state = oneCall("run_command", { cmd: "echo hi" }, RAN);
  assert.ok(state.open.includes("terminal"));
  assert.deepEqual([state.runs[0].cmd, state.runs[0].stdout, state.runs[0].by], ["echo hi", "hi\n", "agent"]);
});

test("a written file opens Files with the file, and asks for its folder to be listed", () => {
  const state = oneCall("write_file", { path: "/workspace/notes/plan.md", content: "# Plan" }, { status: "done", exit_code: 0, path: "/workspace/notes/plan.md" });
  assert.ok(state.open.includes("files"));
  assert.deepEqual(state.files.opened, { path: "/workspace/notes/plan.md", text: "# Plan", cut: false, wrote: true });
  assert.equal(state.files.relist, "/workspace/notes");
});

test("a page read opens the browser with the page", () => {
  const state = oneCall("browser_open", { url: "https://example.com" }, { status: "done", page: { url: "https://example.com/", title: "Example", text: "Hello" } });
  assert.ok(state.open.includes("browser"));
  assert.deepEqual([state.browser?.title, state.browser?.state], ["Example", "read"]);
});

test("a staged mail opens Mail waiting for the owner's yes", () => {
  const state = oneCall("send_agent_mail", { to: "a@example.com", subject: "Hi", body: "Hello" }, { status: "queued_for_approval", approval_id: "ap1", summary: "A mail" });
  assert.ok(state.open.includes("mail"));
  assert.deepEqual([state.drafts[0].state, state.drafts[0].approvalId, state.drafts[0].to], ["waiting", "ap1", "a@example.com"]);
});

test("each schedule tool opens Schedules and counts a change once it answered", () => {
  for (const tool of ["create_schedule", "list_schedules", "delete_schedule"]) {
    const state = oneCall(tool, { task: "Report" }, { status: "done" });
    assert.ok(state.open.includes("schedules"), tool);
    assert.equal(state.schedulesChanged, 1, tool);
  }
});

test("answers pair with the oldest open call of their tool", () => {
  const step = takePage(
    NEW_BOOK,
    page([
      ev("s", "turn_start"),
      ev("s", "tool_call", { tool: "run_command", args: { cmd: "first" } }),
      ev("s", "tool_call", { tool: "run_command", args: { cmd: "second" } }),
      ev("s", "tool_result", { tool: "run_command", result: { ...RAN, output: { stdout: "1\n", stderr: "" } } }),
    ]),
    NOW,
  );
  const state = desk(step.actions);
  assert.deepEqual(
    state.runs.map((run) => [run.cmd, run.state]),
    [
      ["first", "done"],
      ["second", "running"],
    ],
  );
});

test("the end of the page's own turn leaves the open calls of a turn started elsewhere", () => {
  const feed = takePage(NEW_BOOK, page([ev("s", "turn_start"), ev("s", "tool_call", { tool: "run_command", args: { cmd: "long" } })]), NOW);
  const during = desk(feed.actions, deskReducer(EMPTY_DESK, { kind: "asked", message: "Hi" }));
  const ownDone = deskReducer(during, { kind: "event", event: { type: "done", reply: "Hello" } });
  assert.equal(Object.keys(ownDone.calls).length, 1);
  const answered = takePage(feed.book, page([ev("s", "tool_result", { tool: "run_command", result: RAN })]), NOW);
  assert.equal(desk(answered.actions, ownDone).runs[0].state, "done");
});

// ── Files and the clock ──

test("the folder of a file: absolute, from /workspace, and at the root", () => {
  assert.equal(folderOf("/workspace/a/b.txt"), "/workspace/a");
  assert.equal(folderOf("notes.txt"), "/workspace");
  assert.equal(folderOf("./src/main.py"), "/workspace/src");
  assert.equal(folderOf("/top.txt"), "/");
  assert.equal(folderOf("  "), null);
});

test("reading a file in the folder already listed lists nothing again; reading one elsewhere does", () => {
  const listed: DeskState = { ...EMPTY_DESK, files: { ...EMPTY_DESK.files, path: "/workspace/", state: "listed" } };
  const read = (path: string) =>
    desk(
      [
        { kind: "event", event: { type: "tool_call_start", id: "r", name: "read_file" } },
        { kind: "event", event: { type: "tool_call_end", id: "r", name: "read_file", arguments: { path } } },
        { kind: "event", event: { type: "tool_result", id: "r", name: "read_file", result: { status: "done", exit_code: 0, path, output: { stdout: "x" } } } },
      ],
      listed,
    );
  assert.equal(read("/workspace/a.txt").files.relist, null);
  assert.equal(read("/workspace/sub/a.txt").files.relist, "/workspace/sub");
  // Any listing that starts takes the request over.
  const listing = deskReducer(read("/workspace/sub/a.txt"), { kind: "event", event: { type: "tool_call_start", id: "l", name: "list_files" } });
  assert.equal(deskReducer(listing, { kind: "event", event: { type: "tool_call_end", id: "l", name: "list_files", arguments: { path: "/workspace/sub" } } }).files.relist, null);
  assert.equal(deskReducer(read("/workspace/sub/a.txt"), { kind: "relisted" }).files.relist, null);
});

test("the clock shows the viewer's own time and zone", () => {
  const at = Date.parse("2026-12-08T14:05:00Z");
  assert.equal(deskClockWords(at, "UTC", "en-GB"), "Tue 8 Dec  14:05 UTC");
  assert.equal(deskClockWords(at, "Asia/Kolkata", "en-IN"), "Tue 8 Dec  07:35 pm IST");
});

// ── Workflows and live output ──

test("a workflow's turns say so in the menu bar, its test runs as a test run", () => {
  assert.equal(workingPhase(false, [{ conversation: "c", surface: "workflow" }]), "Working · Workflow");
  assert.equal(workingPhase(false, [{ conversation: "c", surface: "workflow_test" }]), "Working · Test run");
});

function progress(conversation: string, text: string, stream = "s1"): ActivityEvent {
  return ev(conversation, "tool_progress", { tool: "run_command", args: { stream_id: stream }, text });
}

test("a command's output is added to its terminal run as it comes, and its answer replaces it with the whole output", () => {
  const start = takePage(NEW_BOOK, page([ev("w", "turn_start", { surface: "workflow" }), ev("w", "tool_call", { tool: "run_command", args: { cmd: "make" } })]), NOW);
  const first = takePage(start.book, page([progress("w", "step 1\n"), progress("w", "step 2\n")]), NOW);
  const running = desk([...start.actions, ...first.actions]);
  assert.equal(running.runs.length, 1);
  assert.equal(running.runs[0].state, "running");
  assert.equal(running.runs[0].stdout, "step 1\nstep 2\n");

  const result = { status: "done", exit_code: 0, ms: 900, output: { stdout: "step 1\nstep 2\nstep 3\n", stderr: "" } };
  const end = takePage(first.book, page([ev("w", "tool_result", { tool: "run_command", result })]), NOW);
  const done = desk(end.actions, running);
  assert.equal(done.runs[0].state, "done");
  assert.equal(done.runs[0].stdout, "step 1\nstep 2\nstep 3\n", "replaced, not added to");
});

test("output that comes after its command ended, or from another command's stream, is left out", () => {
  const start = takePage(NEW_BOOK, page([ev("w", "turn_start"), ev("w", "tool_call", { tool: "run_command", args: { cmd: "a" } }), progress("w", "a1\n", "sa")]), NOW);
  const shown = desk(start.actions);
  assert.equal(shown.runs[0].stream, "sa");
  // Another stream for the same running command is not its output.
  const wrong = takePage(start.book, page([progress("w", "b1\n", "sb")]), NOW);
  assert.equal(desk(wrong.actions, shown).runs[0].stdout, "a1\n");
  const ended = desk(takePage(start.book, page([ev("w", "tool_result", { tool: "run_command", result: RAN })]), NOW).actions, shown);
  const late = takePage(start.book, page([progress("w", "a2\n", "sa")]), NOW);
  assert.equal(desk(late.actions, ended).runs[0].stdout, "hi\n");
});

test("the page's own turn gets its live output too, on the command it shows running", () => {
  const own: DeskState = desk([
    { kind: "asked", message: "build it" },
    { kind: "event", event: { type: "tool_call_start", id: "call_1", name: "run_command" } },
    { kind: "event", event: { type: "tool_call_end", id: "call_1", name: "run_command", arguments: { cmd: "make" } } },
  ]);
  const step = takePage(ownTurnSent(NEW_BOOK, "mine"), page([ev("mine", "turn_start", { surface: "web" }), progress("mine", "compiling\n", "s9")]), NOW);
  assert.equal(desk(step.actions, own).runs[0].stdout, "compiling\n");
});

test("a progress event without text or for another tool does nothing", () => {
  const start = takePage(NEW_BOOK, page([ev("w", "turn_start"), ev("w", "tool_call", { tool: "run_command", args: { cmd: "a" } })]), NOW);
  assert.deepEqual(takePage(start.book, page([progress("w", "")]), NOW).actions, []);
  assert.deepEqual(takePage(start.book, page([ev("w", "tool_progress", { tool: "browser_open", text: "x" })]), NOW).actions, []);
});

test("the feed is read every second while a turn runs, every three seconds otherwise, and slower after errors", () => {
  assert.equal(pollDelay(NEW_BOOK, false, 0), POLL_EVERY_MS);
  assert.equal(pollDelay(NEW_BOOK, true, 0), POLL_RUNNING_MS);
  const elsewhere = takePage(NEW_BOOK, page([ev("s", "turn_start")]), NOW).book;
  assert.equal(pollDelay(elsewhere, false, 0), POLL_RUNNING_MS);
  assert.equal(pollDelay(elsewhere, true, 2), POLL_BACKED_OFF_MS);
  assert.equal(pollDelay(NEW_BOOK, false, 1), POLL_EVERY_MS);
});
