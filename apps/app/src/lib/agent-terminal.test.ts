import assert from "node:assert/strict";
import test from "node:test";

import type { TerminalRun } from "./agent-desktop";
import { TerminalSession } from "./agent-terminal";

// The colour and erase codes are not what these tests are about; a screen that drops them shows the words.
// Matches one ANSI control sequence: ESC, "[", digits and semicolons, then a letter.
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

function screen() {
  let raw = "";
  return {
    write: (text: string) => {
      raw += text;
    },
    words: () => raw.replace(ANSI, ""),
  };
}

function run(fields: Partial<TerminalRun> & Pick<TerminalRun, "id">): TerminalRun {
  return { by: "agent", cmd: "", state: "typing", exitCode: null, ms: null, stdout: "", stderr: "", cut: false, note: null, stream: null, ...fields };
}

const PROMPT = "alex@computer:/workspace$ ";

function session(options: { onRun?: ((cmd: string) => void) | null; busy?: boolean } = {}) {
  const shown = screen();
  const sent: string[] = [];
  const made = new TerminalSession(shown, {
    name: "alex",
    onRun: options.onRun === undefined ? (cmd) => sent.push(cmd) : options.onRun,
    isBusy: () => options.busy === true,
    typeEveryMs: 0,
  });
  return { shown, sent, made };
}

function typeLine(made: TerminalSession, line: string) {
  for (const key of line) made.key(key);
  made.key("\r");
}

test("an empty terminal waits at a prompt", () => {
  const { shown, made } = session();
  made.sync([]);
  assert.equal(shown.words(), PROMPT);
});

test("a command of the agent is written as it becomes known: prompt, command, output, then a new prompt", () => {
  const { shown, made } = session();
  made.sync([]);
  made.sync([run({ id: "c1" })]);
  assert.equal(shown.words(), PROMPT, "the waiting prompt becomes the run's own");
  made.sync([run({ id: "c1", cmd: "python3 --version", state: "running" })]);
  assert.equal(shown.words(), `${PROMPT}python3 --version\r\n`);
  made.sync([run({ id: "c1", cmd: "python3 --version", state: "done", exitCode: 0, stdout: "Python 3.13.5\n" })]);
  assert.equal(shown.words(), `${PROMPT}python3 --version\r\nPython 3.13.5\r\n${PROMPT}`);
});

test("a failed command says its exit code, and a refused one says why nothing ran", () => {
  const { shown, made } = session();
  made.sync([
    run({ id: "c1", cmd: "ls nope", state: "done", exitCode: 2, stderr: "ls: cannot access 'nope'\n" }),
    run({ id: "c2", cmd: "curl example.com", state: "refused", note: "Not run: your agent needs a verified owner." }),
  ]);
  assert.equal(
    shown.words(),
    `${PROMPT}ls nope\r\nls: cannot access 'nope'\r\n[exit 2]\r\n${PROMPT}curl example.com\r\nNot run: your agent needs a verified owner.\r\n${PROMPT}`,
  );
});

test("what the owner types is sent on Enter, and its output goes under their own line", () => {
  const { shown, sent, made } = session();
  made.sync([]);
  typeLine(made, "lss\x7f -la".replace("\x7f", ""));
  assert.deepEqual(sent, ["lss -la"]);
  made.sync([run({ id: "you-1", by: "you", cmd: "lss -la", state: "done", exitCode: 127, stderr: "bash: lss: command not found\n" })]);
  assert.equal(shown.words(), `${PROMPT}lss -la\r\nbash: lss: command not found\r\n[exit 127]\r\n${PROMPT}`);
});

test("backspace takes a letter back before the line is sent", () => {
  const { sent, made } = session();
  made.sync([]);
  for (const key of "lss") made.key(key);
  made.key("\x7f");
  made.key("\r");
  assert.deepEqual(sent, ["ls"]);
});

test("when the agent runs something else for the owner's line, that command gets a line of its own", () => {
  const { shown, made } = session();
  made.sync([]);
  typeLine(made, "show python");
  made.sync([run({ id: "c1", cmd: "python3 --version", state: "done", exitCode: 0, stdout: "Python 3.13.5\n" })]);
  assert.equal(shown.words(), `${PROMPT}show python\r\n${PROMPT}python3 --version\r\nPython 3.13.5\r\n${PROMPT}`);
});

test("a line that no run answered gets its prompt back when the turn ends", () => {
  const { shown, made } = session();
  made.sync([]);
  typeLine(made, "ls");
  made.key("x");
  assert.equal(shown.words(), `${PROMPT}ls\r\n`, "nothing can be typed while the line is on its way");
  made.turnEnded();
  assert.equal(shown.words(), `${PROMPT}ls\r\n${PROMPT}`);
});

test("a bare cd, an empty line and clear are answered here and nothing is sent", () => {
  const { shown, sent, made } = session();
  made.sync([]);
  typeLine(made, "cd notes");
  typeLine(made, "");
  assert.deepEqual(sent, []);
  assert.match(shown.words(), /Every command starts in \/workspace/);
  typeLine(made, "cd notes && ls");
  assert.deepEqual(sent, ["cd notes && ls"]);
});

test("while the agent is in a job the owner's command is not sent", () => {
  const { shown, sent, made } = session({ busy: true });
  made.sync([]);
  typeLine(made, "ls");
  assert.deepEqual(sent, []);
  assert.match(shown.words(), /alex is in the middle of a job/);
});

test("a paste never runs by itself: only its first line is typed, without control characters", () => {
  const { shown, sent, made } = session();
  made.sync([]);
  made.key("echo one\nrm -rf notes\n");
  assert.deepEqual(sent, []);
  assert.equal(shown.words(), `${PROMPT}echo one`);
});

test("the up arrow brings back the line before", () => {
  const { sent, made } = session();
  made.sync([]);
  typeLine(made, "ls");
  made.sync([run({ id: "you-1", by: "you", cmd: "ls", state: "done", exitCode: 0 })]);
  made.key("\x1b[A");
  made.key("\r");
  assert.deepEqual(sent, ["ls", "ls"]);
});

test("a recording takes no keys, and playing it again starts the screen over", () => {
  const { shown, made } = session({ onRun: null });
  made.banner(["alex's computer"]);
  made.sync([run({ id: "c1", cmd: "ls", state: "done", exitCode: 0, stdout: "notes\n" })]);
  made.key("x");
  made.key("\r");
  assert.equal(shown.words(), `alex's computer\r\n${PROMPT}ls\r\nnotes\r\n${PROMPT}`);
  made.sync([]);
  assert.ok(shown.words().endsWith(`alex's computer\r\n${PROMPT}`));
});

test("output that streams while a command runs is written as it comes, and its answer adds only the rest", () => {
  const { shown, made } = session();
  made.sync([]);
  const running = (stdout: string) => run({ id: "c1", cmd: "make", state: "running", stdout });
  made.sync([running("")]);
  made.sync([running("step 1\n")]);
  made.sync([running("step 1\nstep 2")]);
  assert.equal(shown.words(), `${PROMPT}make\r\nstep 1\r\nstep 2`);
  made.sync([run({ id: "c1", cmd: "make", state: "done", exitCode: 0, stdout: "step 1\nstep 2\nstep 3\n" })]);
  assert.equal(shown.words(), `${PROMPT}make\r\nstep 1\r\nstep 2\r\nstep 3\r\n${PROMPT}`, "nothing written twice");
});

test("when the whole output is not what streamed, the screen is drawn again from the runs", () => {
  const { shown, made } = session();
  made.banner(["alex's computer"]);
  made.sync([run({ id: "c0", cmd: "pwd", state: "done", exitCode: 0, stdout: "/workspace\n" })]);
  made.sync([run({ id: "c0", cmd: "pwd", state: "done", exitCode: 0, stdout: "/workspace\n" }), run({ id: "c1", cmd: "make", state: "running", stdout: "out\nerr\n" })]);
  made.sync([
    run({ id: "c0", cmd: "pwd", state: "done", exitCode: 0, stdout: "/workspace\n" }),
    run({ id: "c1", cmd: "make", state: "done", exitCode: 2, stdout: "out\n", stderr: "err\n" }),
  ]);
  const redrawn = `alex's computer\r\n${PROMPT}pwd\r\n/workspace\r\n${PROMPT}make\r\nout\r\nerr\r\n[exit 2]\r\n${PROMPT}`;
  assert.ok(shown.words().endsWith(redrawn));
  assert.equal(shown.words().split("[exit 2]").length, 2, "the end is written once");
});
