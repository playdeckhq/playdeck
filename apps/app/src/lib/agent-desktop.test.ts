import assert from "node:assert/strict";
import test from "node:test";

import { EMPTY_DESK, deskReducer, parseListing, type DeskState, type StreamEvent } from "./agent-desktop";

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
  const state = play([
    { type: "text", delta: "Let me check." },
    { type: "text_to_thinking" },
    { type: "text", delta: "It is " },
    { type: "done", reply: "It is Python 3.12.<action_summary>ran one command</action_summary>" },
  ]);
  assert.equal(state.said, "It is Python 3.12.");
  assert.equal(state.busy, false);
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
