import type { DirectoryBackupRecord } from "@cloudflare/sandbox";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { AgentComputer, ComputerMachine } from "../src/computer";
import type { OutboundProps } from "../src/outbound";

/*
 * Stands in for the Containers runtime and DirectoryBackup in tests (wrangler.jsonc turns real containers off for local
 * runs). It keeps /workspace as a map of path to text and understands a few test commands:
 *
 *   write <path> <text>   stores <text> at <path>
 *   cat <path>            prints the file, exit 1 when it is missing
 *   echo <text>           prints <text> and a newline
 *   exit <n>              exits with <n>
 *   yes <bytes>           prints <bytes> letters "a"
 *   time-limit            exits 124, as timeout(1) does when it ends a command
 *   hang                  runs until a signal or the container's destroy ends it
 *   drip <text>           prints <text> at once, then runs until a signal or the container's destroy ends it
 *   detach                exits 0 at once and leaves a process running until the container is destroyed, as
 *                         `nohup ... &` does
 *
 * and the market's file copy script (src/market.ts, fileExportScript): it prints the file's bytes, exit 4 when it is
 * missing, 3 for a path in `linksOut`, and 5 for a file longer than the script's size limit.
 *
 * What it cannot show is measured on Cloudflare instead: services/agents-s0/RESULTS.md.
 */

const ENCODER = new TextEncoder();
const SIGKILL = 9;
const CHUNK_BYTES = 16 * 1024;

/* Matches the time limit AgentComputer puts in its shell script ("timeout --kill-after=5 <seconds>") and captures it. */
const TIMEOUT_PATTERN = /timeout --kill-after=\d+ (\d+) /;

/* Matches "<verb> <rest>" of a test command, capturing both. */
const COMMAND_PATTERN = /^(\S+)(?: (.*))?$/s;

/* Matches the copy script's first line and its size limit, capturing the path inside /workspace and the limit. */
const EXPORT_PATTERN = /^f=\$\(realpath -e -- '\/workspace\/([^']+)'\)[\s\S]*-le ([0-9]+) \]/;

/* Matches "<path> <text>" for `write`, capturing both. */
const WRITE_PATTERN = /^(\S+) (.*)$/s;

type Run = { readonly code: number; readonly stdout?: string; readonly stderr?: string } | "hang" | { readonly drip: string };

/**
 * Holds calls to one runtime step while `isHolding` is set, so a test can act while AgentComputer awaits that step.
 * Release it with `releaseHeld`: the held promises belong to the computer's object, and workerd refuses to settle them
 * from the test's own context.
 */
export class Gate {
  isHolding = false;
  readonly #waiting: Array<() => void> = [];

  /** Calls waiting at the gate now. */
  get waiting(): number {
    return this.#waiting.length;
  }

  async pass(): Promise<void> {
    if (!this.isHolding) return;
    await new Promise<void>((resolve) => {
      this.#waiting.push(resolve);
    });
  }

  release(): void {
    this.isHolding = false;
    for (const resolve of this.#waiting.splice(0)) resolve();
  }
}

function chunksOf(text: string): Uint8Array[] {
  const bytes = ENCODER.encode(text);
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_BYTES) chunks.push(bytes.slice(offset, offset + CHUNK_BYTES));
  return chunks;
}

/** A stream that yields `text` and then ends once `ended` settles. */
function streamOf(text: string, ended: Promise<unknown>): ReadableStream<Uint8Array> {
  const pending = chunksOf(text);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = pending.shift();
      if (next !== undefined) {
        controller.enqueue(next);
        return;
      }
      await ended;
      controller.close();
    },
  });
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<ArrayBuffer> {
  const buffer = await new Response(stream).arrayBuffer();
  return buffer;
}

class FakeProcess implements ExecProcess {
  readonly stdin = null;
  readonly isPty = false;
  readonly pid: number;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exitCode: Promise<number>;
  readonly #finish: (code: number) => void;
  readonly #onSignal: (signal: number) => boolean;
  #isDone = false;

  /** `onSignal` records the signal and says whether it ends the command. */
  constructor(pid: number, run: Run, onSignal: (signal: number) => boolean) {
    this.pid = pid;
    this.#onSignal = onSignal;
    let finish: (code: number) => void = () => undefined;
    this.exitCode = new Promise<number>((resolve) => {
      finish = resolve;
    });
    this.#finish = (code) => {
      if (this.#isDone) return;
      this.#isDone = true;
      finish(code);
    };
    if (run === "hang" || "drip" in run) {
      this.stdout = streamOf(run === "hang" ? "" : run.drip, this.exitCode);
      this.stderr = streamOf("", this.exitCode);
      return;
    }
    this.stdout = streamOf(run.stdout ?? "", this.exitCode);
    this.stderr = streamOf(run.stderr ?? "", this.exitCode);
    this.#finish(run.code);
  }

  get isDone(): boolean {
    return this.#isDone;
  }

  async output(): Promise<ExecOutput> {
    const [stdout, stderr, exitCode] = await Promise.all([readAll(this.stdout), readAll(this.stderr), this.exitCode]);
    return { stdout, stderr, exitCode };
  }

  /** A signal ends the fake command the way the shell reports it: 128 + the signal. */
  kill(signal: number = 15): void {
    if (this.#onSignal(signal)) this.#finish(128 + signal);
  }

  /** The container's destroy kills everything inside it. */
  end(code: number): void {
    this.#finish(code);
  }

  resize(): void {
    throw new Error("the fake has no terminal");
  }
}

export interface ExecCall {
  readonly argv: readonly string[];
  readonly options: ContainerExecOptions | undefined;
  /** The test command, for command execs (null for the readiness check). */
  readonly cmd: string | null;
  readonly timeoutSec: number | null;
}

export class FakeComputer {
  /** Every runtime step in order, to check what AgentComputer does first. */
  readonly log: string[] = [];
  readonly starts: ContainerStartupOptions[] = [];
  readonly destroys: string[] = [];
  readonly signals: number[] = [];
  readonly execs: ExecCall[] = [];
  readonly inactivityTimeouts: number[] = [];
  readonly outboundProps: OutboundProps[] = [];
  /** Saved archives by id: a copy of /workspace each. */
  readonly archives = new Map<string, Map<string, string>>();
  readonly deletedArchives: string[] = [];
  /** /workspace inside the running container. A new container starts empty; restore fills it. */
  files = new Map<string, string>();
  running = false;
  ca: "installed" | "missing" = "installed";
  failStart = false;
  failReady = false;
  failRestore = false;
  /** How many of the next backups throw, as an R2 outage would. */
  failBackups = 0;
  /** Commands then trap SIGTERM and keep running, as a program with its own handler may. SIGKILL still ends them. */
  ignoreSignals = false;
  /** Paths whose link leads out of /workspace, for the copy script. */
  readonly linksOut = new Set<string>();
  /** Processes `detach` left running. A destroy ends them. */
  detached = 0;
  readonly backupGate = new Gate();
  /** Holds command execs only, never the readiness check. */
  readonly launchGate = new Gate();
  readonly destroyGate = new Gate();
  readonly machine: ComputerMachine;
  readonly #processes = new Set<FakeProcess>();
  #nextPid = 100;
  #nextArchive = 1;

  constructor() {
    const fake = this;
    this.machine = {
      container: {
        get running(): boolean {
          return fake.running;
        },
        get images(): Record<string, string> {
          return { base: "registry.cloudflare.com/test/agent-computer@sha256:fake" };
        },
        start: (options) => fake.#start(options),
        destroy: async (reason?: unknown) => {
          await fake.destroyGate.pass();
          fake.#destroy(reason);
        },
        exec: async (argv, options) => {
          if (argv[0] !== "sh") await fake.launchGate.pass();
          return fake.#exec(argv, options);
        },
        setInactivityTimeout: async (ms) => {
          fake.inactivityTimeouts.push(Number(ms));
        },
      },
      backups: {
        intercept: async () => {
          fake.log.push("backup-intercept");
        },
        backup: async (options) => {
          await fake.backupGate.pass();
          return fake.#backup(options.dir, options.name);
        },
        restore: async (record) => fake.#restore(record),
        delete: async (record) => {
          fake.archives.delete(record.id);
          fake.deletedArchives.push(record.id);
        },
      },
      interceptHttps: async (props) => {
        fake.log.push("intercept-https");
        fake.outboundProps.push(props);
      },
      interceptHttp: async (props) => {
        fake.log.push("intercept-http");
        fake.outboundProps.push(props);
      },
    };
  }

  /** Commands still running. */
  get runningCommands(): number {
    return [...this.#processes].filter((process) => !process.isDone).length;
  }

  /** The command execs only, without the readiness checks. */
  get commandExecs(): readonly ExecCall[] {
    return this.execs.filter((call) => call.cmd !== null);
  }

  /** Ends every hanging command as if it exited with `code`. */
  finishHanging(code = 0): void {
    for (const process of this.#processes) process.end(code);
  }

  #start(options: ContainerStartupOptions | undefined): void {
    if (this.running) throw new Error("the fake container is already running");
    if (this.failStart) throw new Error("the fake container would not start");
    this.starts.push(options ?? {});
    this.running = true;
    this.files = new Map();
    this.log.push("start");
  }

  #destroy(reason: unknown): void {
    this.running = false;
    this.destroys.push(typeof reason === "string" ? reason : String(reason));
    this.log.push("destroy");
    this.detached = 0;
    for (const process of this.#processes) process.end(137);
  }

  #exec(argv: string[], options: ContainerExecOptions | undefined): ExecProcess {
    if (!this.running) throw new Error("the fake container is not running");
    const isReadiness = argv[0] === "sh";
    const cmd = isReadiness ? null : (argv[4] ?? "");
    const limit = TIMEOUT_PATTERN.exec(argv[2] ?? "")?.[1];
    this.execs.push({ argv, options, cmd, timeoutSec: limit === undefined ? null : Number(limit) });
    const run = cmd === null ? this.#readiness() : this.#run(cmd);
    const process = new FakeProcess(this.#nextPid++, run, (signal) => {
      this.signals.push(signal);
      return signal === SIGKILL || !this.ignoreSignals;
    });
    this.#processes.add(process);
    if (isReadiness) this.log.push("ready");
    return process;
  }

  #readiness(): Run {
    if (this.failReady) return { code: 1, stderr: "entrypoint did not finish" };
    return { code: 0, stdout: `${this.ca}\n` };
  }

  #run(cmd: string): Run {
    const exported = EXPORT_PATTERN.exec(cmd);
    if (exported !== null) return this.#export(exported[1] ?? "", Number(exported[2]));
    const [, verb, rest = ""] = COMMAND_PATTERN.exec(cmd) ?? [];
    switch (verb) {
      case "write": {
        const [, path, text] = WRITE_PATTERN.exec(rest) ?? [];
        if (path === undefined || text === undefined) return { code: 2, stderr: "usage: write <path> <text>" };
        this.files.set(path, text);
        return { code: 0 };
      }
      case "cat": {
        const text = this.files.get(rest);
        return text === undefined ? { code: 1, stderr: `cat: ${rest}: No such file` } : { code: 0, stdout: text };
      }
      case "echo":
        return { code: 0, stdout: `${rest}\n` };
      case "exit":
        return { code: Number(rest) };
      case "yes":
        return { code: 0, stdout: "a".repeat(Number(rest)) };
      case "time-limit":
        return { code: 124 };
      case "hang":
        return "hang";
      case "drip":
        return { drip: rest };
      case "detach":
        this.detached += 1;
        return { code: 0 };
      default:
        return { code: 127, stderr: `${verb ?? ""}: command not found` };
    }
  }

  #export(path: string, limit: number): Run {
    if (this.linksOut.has(path)) return { code: 3 };
    const text = this.files.get(path);
    if (text === undefined) return { code: 4 };
    if (ENCODER.encode(text).byteLength > limit) return { code: 5 };
    return { code: 0, stdout: text };
  }

  #backup(dir: string, name: string | undefined): DirectoryBackupRecord {
    if (!this.running) throw new Error("backup needs a running container");
    if (this.failBackups > 0) {
      this.failBackups -= 1;
      throw new Error("R2 is unavailable");
    }
    const id = `archive-${this.#nextArchive++}`;
    this.archives.set(id, new Map(this.files));
    this.log.push("backup");
    const size = [...this.files.values()].reduce((total, text) => total + ENCODER.encode(text).byteLength, 0);
    const record: DirectoryBackupRecord = { id, dir, size, sha256: "0".repeat(64), format: "tar+zstd/1" };
    return name === undefined ? record : { ...record, name };
  }

  #restore(record: DirectoryBackupRecord): void {
    if (this.failRestore) throw new Error("restore failed");
    const archive = this.archives.get(record.id);
    if (archive === undefined) throw new Error(`no archive ${record.id}`);
    this.files = new Map(archive);
    this.log.push("restore");
  }
}

export function computerStub(name: string): DurableObjectStub<AgentComputer> {
  return env.AGENT_COMPUTER.getByName(name);
}

/** Puts a fake container in the agent's computer. It stays until the object is evicted. */
export async function attachFake(name: string, fake: FakeComputer = new FakeComputer()): Promise<FakeComputer> {
  await runInDurableObject(computerStub(name), (computer: AgentComputer) => {
    computer.machine = fake.machine;
  });
  return fake;
}

/**
 * Ends the agent's hanging fake commands from inside its computer: their streams belong to that object, and workerd
 * refuses to settle them from the test's own context.
 */
export async function finishHanging(name: string, fake: FakeComputer, code = 0): Promise<void> {
  await runInDurableObject(computerStub(name), () => {
    fake.finishHanging(code);
  });
}

/** Lets the calls held at `gate` go on, from inside the agent's computer (see Gate). */
export async function releaseHeld(name: string, gate: Gate): Promise<void> {
  await runInDurableObject(computerStub(name), () => {
    gate.release();
  });
}

/** Reads or writes the computer's own stored values (the keys in src/computer.ts KEY). */
export async function computerStorage<T>(name: string, use: (storage: DurableObjectStorage) => Promise<T>): Promise<T> {
  return runInDurableObject(computerStub(name), (_computer: AgentComputer, state) => use(state.storage));
}
