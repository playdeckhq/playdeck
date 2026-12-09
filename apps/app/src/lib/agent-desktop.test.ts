import assert from "node:assert/strict";
import test from "node:test";

import { EMPTY_DESK, appOfTool, deskReducer, frontApp, inOwnerWords, parseListing, spokenSoFar, type DeskState, type StreamEvent } from "./agent-desktop";

function play(events: StreamEvent[], from: DeskState = EMPTY_DESK): DeskState {
  return events.reduce((state, event) => deskReducer(state, { kind: "event", event }), from);
}

const LISTING = [
  "total 16",
  "drwxr-xr-x 3 root root 4096 Dec  4 12:01 .",
  "drwxr-xr-x 1 root root 4096 Dec  4 11:48 ..",
  "-rw-r--r-- 1 root root  337 Dec  4 12:01 notes.txt",
  "drwxr-xr-x 2 root root 4096 Dec  4 11:49 data",
  "-rw-r--r-- 1 root root   12 Dec  4 11:50 my plan.md",
  "lrwxrwxrwx 1 root root    9 Dec  4 11:51 latest -> notes.txt",
].join("\n");

test("a command opens the terminal, shows what was typed, then what the computer printed", () => {
  const typing = play([{ type: "tool_call_start", id: "c1", name: "run_command" }]);
  assert.deepEqual(typing.open, ["terminal"]);
  assert.equal(typing.runs[0].state, "typing");

  const running = play([{ type: "tool_call_end", id: "c1", name: "run_command", arguments: { cmd: "python3 --version" } }], typing);
  assert.equal(running.runs[0].cmd, "python3 --version");
  assert.equal(running.runs[0].state, "running");

  const done = play(
    [{ type: "tool_result", id: "c1", name: "run_command", result: { status: "done", exit_code: 0, ms: 412, time_limit_hit: false, output: { stdout: "Python 3.12.3\n", stderr: "" } } }],
    running,
  );
  assert.deepEqual(
    { state: done.runs[0].state, exit: done.runs[0].exitCode, ms: done.runs[0].ms, out: done.runs[0].stdout },
    { state: "done", exit: 0, ms: 412, out: "Python 3.12.3\n" },
  );
  assert.deepEqual(done.calls, {});
});

test("a command the level does not open is shown as refused, with the API's reason, and nothing printed", () => {
  const state = play([
    { type: "tool_call_start", id: "c1", name: "run_command" },
    { type: "tool_call_end", id: "c1", name: "run_command", arguments: { cmd: "curl https://example.com" } },
    { type: "tool_result", id: "c1", name: "run_command", result: { status: "error", error: "refused", error_message: "Not run: your agent needs a verified owner.", refused: true } },
  ]);
  assert.equal(state.runs[0].state, "refused");
  assert.equal(state.runs[0].note, "Not run: your agent needs a verified owner.");
  assert.equal(state.runs[0].stdout, "");
});

test("a result that arrives as JSON text is read the same as an object", () => {
  const state = play([
    { type: "tool_call_start", id: "c1", name: "run_command" },
    { type: "tool_call_end", id: "c1", name: "run_command", arguments: { cmd: "true" } },
    { type: "tool_result", id: "c1", name: "run_command", result: JSON.stringify({ status: "done", exit_code: 0, ms: 3, output: { stdout: "", stderr: "" } }) },
  ]);
  assert.equal(state.runs[0].state, "done");
});

test("ls -la becomes rows: folders first, names with spaces whole, links without their target, no dot entries", () => {
  assert.deepEqual(
    parseListing(LISTING).map((row) => [row.name, row.kind, row.bytes]),
    [
      ["data", "folder", 4096],
      ["latest", "link", 9],
      ["my plan.md", "file", 12],
      ["notes.txt", "file", 337],
    ],
  );
  assert.deepEqual(parseListing("ls: cannot access '/workspace/x': No such file or directory"), []);
});

test("listing a folder brings Files to the front over the terminal", () => {
  const state = play([
    { type: "tool_call_start", id: "c1", name: "run_command" },
    { type: "tool_call_start", id: "f1", name: "list_files" },
    { type: "tool_call_end", id: "f1", name: "list_files", arguments: {} },
    { type: "tool_result", id: "f1", name: "list_files", result: { status: "done", exit_code: 0, path: "/workspace", output: { stdout: LISTING, stderr: "" } } },
  ]);
  assert.deepEqual(state.open, ["terminal", "files"]);
  assert.equal(state.files.state, "listed");
  assert.equal(state.files.rows.length, 4);
});

test("a folder that is not there says so in the computer's own words", () => {
  const state = play([
    { type: "tool_call_start", id: "f1", name: "list_files" },
    { type: "tool_call_end", id: "f1", name: "list_files", arguments: { path: "/workspace/none" } },
    { type: "tool_result", id: "f1", name: "list_files", result: { status: "done", exit_code: 2, path: "/workspace/none", output: { stdout: "", stderr: "ls: cannot access '/workspace/none': No such file or directory\n" } } },
  ]);
  assert.equal(state.files.state, "failed");
  assert.match(state.files.note ?? "", /No such file/);
});

test("a file the agent writes shows the text it sent, and a file it reads shows what the computer printed", () => {
  const wrote = play([
    { type: "tool_call_start", id: "w1", name: "write_file" },
    { type: "tool_call_end", id: "w1", name: "write_file", arguments: { path: "notes/brief.md", content: "# Brief\n" } },
    { type: "tool_result", id: "w1", name: "write_file", result: { status: "done", exit_code: 0, path: "/workspace/notes/brief.md", bytes_written: 8, output: { stdout: "", stderr: "" } } },
  ]);
  assert.deepEqual(wrote.files.opened, { path: "/workspace/notes/brief.md", text: "# Brief\n", cut: false, wrote: true });

  const read = play([
    { type: "tool_call_start", id: "r1", name: "read_file" },
    { type: "tool_call_end", id: "r1", name: "read_file", arguments: { path: "notes.txt" } },
    { type: "tool_result", id: "r1", name: "read_file", result: { status: "done", exit_code: 0, path: "/workspace/notes.txt", output: { stdout: "hello\n", stderr: "", stdout_truncated: true } } },
  ]);
  assert.deepEqual(read.files.opened, { path: "/workspace/notes.txt", text: "hello\n", cut: true, wrote: false });
});

test("a page the agent opens is shown with its address, its title and what was read", () => {
  const state = play([
    { type: "tool_call_start", id: "b1", name: "browser_open" },
    { type: "tool_call_end", id: "b1", name: "browser_open", arguments: { url: "https://example.com" } },
    { type: "tool_result", id: "b1", name: "browser_open", result: { status: "done", page: { url: "https://example.com/", title: "Example Domain", text: "Example Domain. This domain is for use in examples.", elements: [{ ref: "e1", tag: "a", type: "", label: "More information" }] } } },
  ]);
  assert.deepEqual(state.open, ["browser"]);
  assert.deepEqual(
    { url: state.browser?.url, title: state.browser?.title, elements: state.browser?.elements, state: state.browser?.state },
    { url: "https://example.com/", title: "Example Domain", elements: 1, state: "read" },
  );
});

test("a mail the agent writes waits for the owner, and the owner's answer is what changes it", () => {
  const waiting = play([
    { type: "tool_call_start", id: "m1", name: "send_agent_mail" },
    { type: "tool_call_end", id: "m1", name: "send_agent_mail", arguments: { to: "sam@example.com", subject: "Hello", body: "I am online." } },
    { type: "tool_result", id: "m1", name: "send_agent_mail", result: { status: "queued_for_approval", approval_id: "a-1", summary: "Send a mail to sam@example.com" } },
  ]);
  assert.deepEqual(waiting.open, ["mail"]);
  assert.deepEqual(
    { to: waiting.drafts[0].to, state: waiting.drafts[0].state, approval: waiting.drafts[0].approvalId },
    { to: "sam@example.com", state: "waiting", approval: "a-1" },
  );
  const declined = deskReducer(waiting, { kind: "draft", id: "m1", state: "declined" });
  assert.equal(declined.drafts[0].state, "declined");
});

test("what the agent says before a tool call is dropped, and the final reply loses its summary tags", () => {
  const state = play(
    [
      { type: "text", delta: "Let me check." },
      { type: "text_to_thinking" },
      { type: "text", delta: "It is " },
      { type: "done", reply: "It is Python 3.12.<action_summary>ran one command</action_summary>" },
    ],
    deskReducer(EMPTY_DESK, { kind: "asked", message: "Which Python?" }),
  );
  assert.equal(state.said, "It is Python 3.12.");
  assert.equal(state.busy, false);
  assert.deepEqual(state.thread, [
    { from: "you", text: "Which Python?" },
    { from: "agent", text: "It is Python 3.12." },
  ]);
  // The stream closing after its last event sends a second `done`; the reply is not said twice.
  assert.equal(play([{ type: "done" }], state).thread.length, 2);
});

test("a tool that has no window changes nothing on the desktop", () => {
  const state = play([
    { type: "tool_call_start", id: "x1", name: "search_playdeck_network" },
    { type: "tool_result", id: "x1", name: "search_playdeck_network", result: { status: "success" } },
  ]);
  assert.deepEqual(state, EMPTY_DESK);
});

test("closing a window takes it off the screen, and opening one that is open only brings it forward", () => {
  let state = deskReducer(EMPTY_DESK, { kind: "open", app: "terminal" });
  state = deskReducer(state, { kind: "open", app: "mail" });
  state = deskReducer(state, { kind: "open", app: "terminal" });
  assert.deepEqual(state.open, ["mail", "terminal"]);
  assert.deepEqual(deskReducer(state, { kind: "close", app: "mail" }).open, ["terminal"]);
});

test("the recording of the first agent plays to the end: a command ran, a folder was listed, a page was read and a mail waits", async () => {
  const { FIRST_AGENT_RECORDING } = await import("./agent-desktop-recording");
  assert.ok(FIRST_AGENT_RECORDING, "a recording is there to play");
  const state = play(FIRST_AGENT_RECORDING.events.map((item) => item.event), deskReducer(EMPTY_DESK, { kind: "asked" }));
  assert.equal(state.busy, false);
  assert.deepEqual(state.calls, {});
  assert.deepEqual(state.runs.map((run) => [run.cmd, run.state, run.exitCode]), [["python3 --version", "done", 0]]);
  assert.equal(state.files.state, "listed");
  assert.ok(state.files.rows.some((row) => row.name === "notes" && row.kind === "folder"));
  assert.equal(state.browser?.title, "Example Domain");
  assert.deepEqual(state.drafts.map((draft) => [draft.to, draft.state]), [["hello@example.com", "waiting"]]);
  assert.ok(state.said.length > 0);
  // The events are in the order they came.
  const times = FIRST_AGENT_RECORDING.events.map((item) => item.at);
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
});

test("a window put away in the dock stays open, and comes back to the front when the agent uses its app", () => {
  let state = deskReducer(EMPTY_DESK, { kind: "open", app: "terminal" });
  state = deskReducer(state, { kind: "open", app: "files" });
  state = deskReducer(state, { kind: "minimise", app: "files" });
  assert.deepEqual(state.open, ["terminal", "files"]);
  assert.deepEqual(state.minimised, ["files"]);
  assert.equal(frontApp(state), "terminal");

  const used = play([{ type: "tool_call_start", id: "f1", name: "list_files" }], state);
  assert.deepEqual(used.minimised, []);
  assert.equal(frontApp(used), "files");

  const closed = deskReducer(deskReducer(state, { kind: "close", app: "files" }), { kind: "close", app: "terminal" });
  assert.deepEqual([closed.open, closed.minimised, frontApp(closed)], [[], [], null]);
});

test("a command the owner types is drawn by the same events, marked as theirs, and is not a turn of the agent", () => {
  const state = play([
    { type: "tool_call_start", id: "you-1", name: "run_command", by: "you" },
    { type: "tool_call_end", id: "you-1", name: "run_command", arguments: { cmd: "ls" } },
    { type: "tool_result", id: "you-1", name: "run_command", result: { status: "done", exit_code: 0, ms: 20, output: { stdout: "notes\n", stderr: "" } } },
  ]);
  assert.deepEqual([state.runs[0].by, state.runs[0].state, state.runs[0].stdout], ["you", "done", "notes\n"]);
  assert.equal(state.busy, false);
  assert.deepEqual(state.thread, []);
});

test("while a reply streams, its summary block is never shown, not even the first letters of its tag", () => {
  assert.equal(spokenSoFar("All done."), "All done.");
  assert.equal(spokenSoFar("All done.\n\n<act"), "All done.");
  assert.equal(spokenSoFar("All done.\n\n<action_summary>\nWrote notes"), "All done.");
  assert.equal(spokenSoFar("All done.\n\n<action_summary>\nWrote notes\n</action_summary>"), "All done.");
  assert.equal(spokenSoFar("Use a < b here"), "Use a < b here", "any other use of the sign is kept");
});

test("a refusal of something the owner did themselves speaks to them, and every other answer is left as it is", () => {
  const stopped = { status: "error", error: "stopped", error_message: "Your principal pressed Stop now, so the computer runs nothing until they press Resume." };
  assert.equal(inOwnerWords(stopped).error_message, "You pressed Stop now, so the computer runs nothing until you press Resume.");
  const none = { status: "error", error: "no_agent", error_message: "Your principal has no agent with its own computer yet, so nothing was run." };
  assert.equal(inOwnerWords(none).error_message, "You have no agent with its own computer yet, so nothing was run.");
  const cap = { status: "error", error: "cap", error_message: "Your agent has used today's computer time, so nothing was run." };
  assert.equal(inOwnerWords(cap), cap);
  const ran = { status: "done", exit_code: 0, error: "stopped" };
  assert.equal(inOwnerWords(ran), ran, "a command that ran is never reworded, whatever it carries");
});

test("a page read with a picture keeps when it was taken; a step without one keeps the last, a new page drops it", () => {
  const read = play([
    { type: "tool_call_start", id: "b1", name: "browser_open" },
    { type: "tool_call_end", id: "b1", name: "browser_open", arguments: { url: "https://example.com" } },
    { type: "tool_result", id: "b1", name: "browser_open", result: { status: "done", shot_at: 1765180800000, page: { url: "https://example.com/", title: "Example", text: "Hi" } } },
  ]);
  assert.equal(read.browser?.shotAt, 1765180800000);
  const refused = play(
    [
      { type: "tool_call_start", id: "b2", name: "browser_act" },
      { type: "tool_result", id: "b2", name: "browser_act", result: { status: "error", error: "refused", error_message: "No." } },
    ],
    read,
  );
  assert.equal(refused.browser?.shotAt, 1765180800000);
  const next = play(
    [
      { type: "tool_call_start", id: "b3", name: "browser_open" },
      { type: "tool_call_end", id: "b3", name: "browser_open", arguments: { url: "https://example.org" } },
    ],
    read,
  );
  assert.equal(next.browser?.shotAt, null);
});

test("a workflow tool opens the Workflows window and, once it answers, has the window ask again", () => {
  const state = play([
    { type: "tool_call_start", id: "w1", name: "save_workflow" },
    { type: "tool_call_end", id: "w1", name: "save_workflow", arguments: { name: "Daily plan" } },
    { type: "tool_result", id: "w1", name: "save_workflow", result: { status: "done" } },
  ]);
  assert.deepEqual(state.open, ["workflows"]);
  assert.equal(state.workflowsChanged, 1);
  assert.equal(state.schedulesChanged, 0);
});

test("a market tool opens the Marketplace window and, once it answers, has the window ask again", () => {
  const state = play([
    { type: "tool_call_start", id: "m1", name: "sell_item" },
    { type: "tool_call_end", id: "m1", name: "sell_item", arguments: { title: "Trek road bike" } },
    { type: "tool_result", id: "m1", name: "sell_item", result: { status: "done" } },
  ]);
  assert.deepEqual(state.open, ["market"]);
  assert.equal(state.marketChanged, 1);
  assert.equal(state.workflowsChanged, 0);
  for (const tool of ["my_listings", "withdraw_listing", "search_market", "make_offer", "respond_to_offer", "buy_digital", "start_commission", "deliver_commission"]) {
    assert.equal(appOfTool(tool), "market", tool);
  }
});
