/**
 * What the terminal window on the agent's desktop writes, and what it does with the owner's keys.
 *
 * A terminal emulator is a stream: text goes in and is never taken back. This turns the runs the desktop keeps
 * (lib/agent-desktop.ts) into that stream, one run after another: the prompt, the command typed out, what the
 * computer printed (as it comes while the command runs, then the rest from its answer). It also reads the owner's keys at the waiting prompt and hands a finished line to `onRun`.
 * Nothing here knows about the emulator itself; it writes to a `Screen`, so it is tested with a plain one.
 *
 * The computer runs every command on its own, starting in /workspace (services/agents: nothing a command sets is
 * there for the next one), so the prompt always names /workspace and a bare `cd` is answered here, not sent.
 */
import type { TerminalRun } from "./agent-desktop";

export interface Screen {
  write(text: string): void;
}

export interface TerminalSessionOptions {
  name: string;
  /** Sends a command the owner typed. Null in a recording: the terminal shows and takes no keys. */
  onRun: ((cmd: string) => void) | null;
  /** True while a turn of the agent is running: a command typed then would have to wait for it. */
  isBusy: () => boolean;
  /** Milliseconds between the strokes of a command the agent types. 0 writes a command whole. */
  typeEveryMs: number;
}

const ESC = "\x1b";
const RESET = `${ESC}[0m`;
const DIM = `${ESC}[2m`;
const YELLOW = `${ESC}[33m`;
const GREEN = `${ESC}[32m`;
const BLUE = `${ESC}[34m`;
// Erase the whole row and go back to its start.
const ERASE_LINE = `${ESC}[2K\r`;
// Erase the screen and what has scrolled off it, then go to the top left.
const ERASE_ALL = `${ESC}[2J${ESC}[3J${ESC}[H`;

const KEY_ENTER = "\r";
const KEY_BACKSPACE = "\x7f";
const KEY_CTRL_C = "\x03";
const KEY_CTRL_L = "\x0c";
const KEY_UP = `${ESC}[A`;
const KEY_DOWN = `${ESC}[B`;

// A command is typed in about this many strokes however long it is, so a long script does not take a minute.
const STROKES = 50;

// A line break as a program prints it; a terminal needs the carriage return too.
const LINE_BREAK = /\r?\n/g;
// `cd` on its own or with one folder and nothing after it: a command that would change nothing that lasts.
const BARE_CD = /^cd(\s+[^;&|]+)?$/;
// Characters a key or a paste can carry that are not text: the C0 controls and DEL.
const NOT_TEXT = /[\x00-\x1f\x7f]/g;

function asLines(text: string): string {
  const withReturns = text.replace(LINE_BREAK, "\r\n");
  return withReturns.endsWith("\r\n") ? withReturns : `${withReturns}\r\n`;
}

/** Everything a finished run leaves under its command line. */
export function resultText(run: TerminalRun): string {
  let out = "";
  if (run.stdout !== "") out += asLines(run.stdout);
  if (run.stderr !== "") out += asLines(run.stderr);
  if (run.state === "refused" || run.state === "failed") out += `${YELLOW}${run.note ?? "It did not run."}${RESET}\r\n`;
  else if (run.note) out += `${DIM}${run.note}${RESET}\r\n`;
  if (run.cut) out += `${DIM}[the rest of the output was cut]${RESET}\r\n`;
  if (run.state === "done" && run.exitCode !== null && run.exitCode !== 0) out += `${DIM}[exit ${run.exitCode}]${RESET}\r\n`;
  return out;
}

// How far a run has got on screen.
type Stage = "prompt" | "typing" | "typed" | "ended";

function onScreen(text: string): string {
  return text.replace(LINE_BREAK, "\r\n");
}

export class TerminalSession {
  private readonly prompt: string;
  private readonly stages = new Map<string, Stage>();
  /** What has been written of a running command's output as it came, by run. Its end is written after it. */
  private readonly streamed = new Map<string, string>();
  /** True while the screen is drawn again from the runs: every command is then written whole. */
  private isRedrawing = false;
  private runs: TerminalRun[] = [];
  /** A prompt is on screen and the owner may type. */
  private isWaiting = false;
  /** What the owner has typed at the waiting prompt. */
  private line = "";
  /** The owner's line that was sent and has no run yet. */
  private sent: string | null = null;
  private readonly history: string[] = [];
  private historyAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private isDisposed = false;
  private bannerText = "";

  constructor(
    private readonly screen: Screen,
    private readonly options: TerminalSessionOptions,
  ) {
    this.prompt = `${GREEN}${options.name}@computer${RESET}:${BLUE}/workspace${RESET}$ `;
  }

  /** Lines shown once at the top, the way a login prints a few before the first prompt. */
  banner(lines: string[]): void {
    this.bannerText = lines.map((line) => `${DIM}${line}${RESET}\r\n`).join("");
    this.screen.write(this.bannerText);
  }

  /** Brings the screen up to date with the runs. Call it whenever they change. */
  sync(runs: TerminalRun[]): void {
    // Runs the screen has shown and that are gone mean the desktop started over (a recording played again).
    const known = new Set(runs.map((run) => run.id));
    if ([...this.stages.keys()].some((id) => !known.has(id))) this.startOver();
    this.runs = runs;
    this.advance();
  }

  /** The agent's turn ended. A line the owner sent that no run answered gets its prompt back. */
  turnEnded(): void {
    if (this.sent === null) return;
    this.sent = null;
    this.advance();
  }

  key(data: string): void {
    if (this.options.onRun === null || !this.isWaiting) return;
    switch (data) {
      case KEY_ENTER:
        return this.enter(this.options.onRun);
      case KEY_BACKSPACE:
        return this.backspace();
      case KEY_CTRL_C:
        this.line = "";
        return this.screen.write(`^C\r\n${this.prompt}`);
      case KEY_CTRL_L:
        return this.screen.write(`${ERASE_ALL}${this.prompt}${this.line}`);
      case KEY_UP:
        return this.recall(-1);
      case KEY_DOWN:
        return this.recall(1);
    }
    // Any other key that sends an escape sequence (left, right, a function key) does nothing here.
    if (data.startsWith(ESC)) return;
    // Typed or pasted text: what is printable, up to the first line break, so a paste never runs by itself.
    const text = data.split(LINE_BREAK)[0].replace(NOT_TEXT, "");
    if (text === "") return;
    this.line += text;
    this.screen.write(text);
  }

  dispose(): void {
    this.isDisposed = true;
    if (this.timer !== null) clearTimeout(this.timer);
  }

  // ── Runs ──

  private advance(): void {
    if (this.isDisposed) return;
    for (const run of this.runs) {
      if (!this.step(run)) return;
    }
    if (!this.isWaiting && this.sent === null) {
      this.screen.write(this.prompt);
      this.isWaiting = true;
      this.line = "";
    }
  }

  /** Writes as much of one run as is known. True once the run is written to its end. */
  private step(run: TerminalRun): boolean {
    let stage = this.stages.get(run.id);
    if (stage === undefined) {
      const first = this.begin(run);
      if (first === null) return false;
      stage = first;
      this.stages.set(run.id, stage);
    }
    if (stage === "prompt") {
      if (run.state === "typing") return false;
      // A run that is already over when it is first seen is drawn whole: it happened before this window showed it.
      const isOver = run.state !== "running";
      if (this.options.typeEveryMs === 0 || isOver || this.isRedrawing) {
        this.screen.write(asLines(run.cmd));
        stage = "typed";
        this.stages.set(run.id, stage);
      } else {
        this.stages.set(run.id, "typing");
        this.type(run.id, run.cmd, 0);
        return false;
      }
    }
    if (stage === "typing") return false;
    if (stage === "typed") {
      if (run.state === "typing") return false;
      if (run.state === "running") {
        this.writeStreamed(run);
        return false;
      }
      if (!this.writeEnd(run)) return false;
      this.stages.set(run.id, "ended");
    }
    return true;
  }

  /** The output a running command has printed since the last write, as it is, with no typing. */
  private writeStreamed(run: TerminalRun): void {
    const written = this.streamed.get(run.id) ?? "";
    // The desktop only ever adds to a running command's output, so what was written is where it starts.
    if (run.stdout.length <= written.length || !run.stdout.startsWith(written)) return;
    this.screen.write(onScreen(run.stdout.slice(written.length)));
    this.streamed.set(run.id, run.stdout);
  }

  /**
   * Writes the end of a run. Its answer holds the whole output, which replaces what streamed: when the streamed text
   * is the start of it, only the rest is written; when it is not (error output came in between, or it was cut), the
   * screen is drawn again from the runs, and false says this run was already written by that.
   */
  private writeEnd(run: TerminalRun): boolean {
    const full = resultText(run);
    const written = this.streamed.get(run.id);
    this.streamed.delete(run.id);
    if (written === undefined || written === "") {
      this.screen.write(full);
      return true;
    }
    const shown = onScreen(written);
    if (full.startsWith(shown)) {
      this.screen.write(full.slice(shown.length));
      return true;
    }
    this.redraw();
    return false;
  }

  /** Clears the screen and writes every run again whole, as they are now. */
  private redraw(): void {
    this.startOver();
    this.isRedrawing = true;
    try {
      this.advance();
    } finally {
      this.isRedrawing = false;
    }
  }

  /** Puts a prompt where the run's command goes. Null while it is not yet known whose command it is. */
  private begin(run: TerminalRun): Stage | null {
    if (this.sent !== null) {
      // The owner pressed Enter and this is the first run since. It is theirs when it is the same command; the
      // agent may also have run something else for them, which then gets a command line of its own.
      if (run.state === "typing") return null;
      const isTheirs = run.cmd.trim() === this.sent.trim();
      this.sent = null;
      if (isTheirs) return "typed";
      this.screen.write(this.prompt);
      return "prompt";
    }
    if (this.isWaiting) {
      // The waiting prompt becomes this run's; anything half typed at it is dropped.
      if (this.line !== "") this.screen.write(`${ERASE_LINE}${this.prompt}`);
      this.isWaiting = false;
      this.line = "";
      return "prompt";
    }
    this.screen.write(this.prompt);
    return "prompt";
  }

  private type(id: string, cmd: string, from: number): void {
    const stroke = Math.max(1, Math.ceil(cmd.length / STROKES));
    this.screen.write(cmd.slice(from, from + stroke).replace(LINE_BREAK, "\r\n"));
    const next = from + stroke;
    if (next < cmd.length) {
      this.timer = setTimeout(() => this.type(id, cmd, next), this.options.typeEveryMs);
      return;
    }
    this.timer = null;
    this.screen.write("\r\n");
    this.stages.set(id, "typed");
    this.advance();
  }

  private startOver(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.stages.clear();
    this.streamed.clear();
    this.isWaiting = false;
    this.line = "";
    this.sent = null;
    this.screen.write(`${ERASE_ALL}${this.bannerText}`);
  }

  // ── The owner's keys ──

  private enter(onRun: (cmd: string) => void): void {
    const cmd = this.line.trim();
    this.line = "";
    this.screen.write("\r\n");
    if (cmd === "") return this.screen.write(this.prompt);
    this.history.push(cmd);
    this.historyAt = this.history.length;
    if (cmd === "clear") return this.screen.write(`${ERASE_ALL}${this.prompt}`);
    if (BARE_CD.test(cmd)) {
      return this.say("Every command starts in /workspace. To work in another folder, write it in one line: cd notes && ls");
    }
    if (this.options.isBusy()) return this.say(`${this.options.name} is in the middle of a job. Try again when it is done.`);
    this.isWaiting = false;
    this.sent = cmd;
    onRun(cmd);
  }

  private say(words: string): void {
    this.screen.write(`${DIM}${words}${RESET}\r\n${this.prompt}`);
  }

  private backspace(): void {
    if (this.line === "") return;
    // By whole characters, so a letter made of two code units is not cut in half.
    this.line = Array.from(this.line).slice(0, -1).join("");
    this.screen.write("\b \b");
  }

  private recall(step: -1 | 1): void {
    const at = this.historyAt + step;
    if (at < 0 || at > this.history.length) return;
    this.historyAt = at;
    // One past the newest line is the empty prompt again.
    this.line = this.history[at] ?? "";
    this.screen.write(`${ERASE_LINE}${this.prompt}${this.line}`);
  }
}
