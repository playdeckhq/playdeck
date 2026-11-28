import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { freemem, loadavg, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { Graph } from './graph.js';
import { Log } from './log.js';

// The Sprite mounts its last five save points here, read-only.
const CHECKPOINTS = '/.sprite/checkpoints';
// The data directory as it sits inside a save point's copy of the disk.
const DATA = 'home/sprite/data';
// A save point takes about a third of a second and the rest answer at once; one this slow is stuck.
const TIMEOUT_MS = 30_000;
const COMMENT_CHARS = 120;
const WINDOW_MS = 10 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
// Only the newest automatic save point sets the windows; a few more are kept for the page.
const KEEP_SAVES = 50;
// A save point made on request: "v" and its number (v1, v12).
const POINT_ID = /^v\d+$/;
// The line that names a new save point: "Checkpoint v3 created successfully".
const MADE = /\bCheckpoint (v\d+) created/i;

export class MachineError extends Error {
  constructor(message, { cause } = {}) {
    super(message, { cause });
    this.name = 'MachineError';
  }
}

function runFile(command, args) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

// Go writes its zero time (0001-01-01) for "never", and nanoseconds, which Date reads down to the millisecond.
function time(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) || date.getUTCFullYear() < 2000 ? null : date.toISOString();
}

// One line, and never starting with a dash, so sprite-env cannot take it for one of its own options.
function cleanComment(text) {
  // Runs of whitespace and control characters, line breaks included; then the dashes and spaces at the start.
  return String(text ?? '').replace(/[\s\u0000-\u001f\u007f]+/g, ' ').replace(/^[-\s]+/, '').slice(0, COMMENT_CHARS).trim();
}

// The id becomes an argument and part of a path, so only the plain form gets through.
function checkId(id) {
  if (typeof id !== 'string' || !POINT_ID.test(id)) throw new MachineError('That is not the name of a save point');
}

const list = (value, what) => {
  if (!Array.isArray(value)) throw new MachineError(`The machine could not ${what}: the answer was not a list`);
  return value.filter((entry) => entry && typeof entry === 'object');
};

// The computer the replica lives on, as far as `sprite-env` tells it. What is passed on is picked field by field:
// commands, folders, process numbers and settings stay out.
export class Machine {
  constructor({ run = runFile, checkpointsDir = CHECKPOINTS } = {}) {
    Object.assign(this, { run, checkpointsDir });
    // Found out on the first call: a laptop has no sprite-env.
    this.available = true;
  }

  async #call(args, what) {
    let output;
    try {
      output = await this.run('sprite-env', args);
    } catch (error) {
      if (error.code === 'ENOENT') {
        this.available = false;
        throw new MachineError('Only on a Sprite', { cause: error });
      }
      // What sprite-env prints when it fails can name paths and settings, so it stays in `cause`, off the page.
      throw new MachineError(`${error.killed ? 'The machine took too long to' : 'The machine could not'} ${what}`, { cause: error });
    }
    this.available = true;
    return String(output);
  }

  async #json(args, what) {
    const output = await this.#call(args, what);
    try {
      return JSON.parse(output);
    } catch (error) {
      throw new MachineError(`The machine could not ${what}: the answer was not readable`, { cause: error });
    }
  }

  async info() {
    const info = await this.#json(['info'], 'say what it is');
    const text = (value) => (typeof value === 'string' ? value : null);
    return { name: text(info?.sprite_name), url: text(info?.sprite_url), version: text(info?.version) };
  }

  async services() {
    const services = list(await this.#json(['services', 'list'], 'list its services'), 'list its services');
    return services.map(({ name, state }) => ({
      name: String(name ?? ''),
      status: String(state?.status ?? 'unknown'),
      started_at: time(state?.started_at),
      ...(Number.isInteger(state?.restart_count) && { restarts: state.restart_count }),
    }));
  }

  // Newest first. `now` is the time of the live disk, which the list carries as a pseudo entry named "Current".
  async savePoints() {
    const entries = list(await this.#json(['checkpoints', 'list'], 'list its save points'), 'list its save points').filter((p) => typeof p.id === 'string');
    const current = entries.find((p) => p.id === 'Current');
    const points = entries.filter((p) => p !== current)
      .map((p) => ({ id: p.id, at: time(p.create_time), comment: String(p.comment ?? ''), auto: p.is_auto === true }))
      .sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''));
    return { now: time(current?.create_time), points };
  }

  async save(comment) {
    const note = cleanComment(comment);
    const output = await this.#call(['checkpoints', 'create', ...(note ? ['--comment', note] : [])], 'make a save point');
    const id = output.match(MADE)?.[1];
    const { points } = await this.savePoints();
    // What create prints is not documented, so when it names no id the newest save point with this comment is the one.
    const point = id ? points.find((p) => p.id === id) : points.find((p) => !p.auto && p.comment === note);
    if (!point) throw new MachineError('A save point was made but could not be found');
    return point;
  }

  // Answers at once; the Sprite then rewinds its disk and restarts everything, this process too.
  async restore(id) {
    checkId(id);
    const point = (await this.savePoints()).points.find((p) => p.id === id);
    if (!point) throw new MachineError('That save point is not there');
    await this.#call(['checkpoints', 'restore', point.id], 'go back to that save point');
    return point;
  }

  async usage() {
    const disk = await statfs('/');
    const memory = totalmem();
    return {
      disk: { total: disk.blocks * disk.bsize, used: (disk.blocks - disk.bfree) * disk.bsize },
      memory: { total: memory, used: memory - freemem() },
      load: loadavg(),
      uptime: Math.round(process.uptime()),
    };
  }

  // The open facts as they were at a save point: null when it is not mounted, empty when it had none yet.
  pastOpenFacts(id) {
    checkId(id);
    const point = join(this.checkpointsDir, id);
    if (!existsSync(point)) return null;
    const file = join(point, DATA, 'open.jsonl');
    if (!existsSync(file)) return [];
    // Log cuts a half-written last line off the file. A save point must stay as it was, so a copy is read instead.
    const dir = mkdtempSync(join(tmpdir(), 'save-point-'));
    try {
      copyFileSync(file, join(dir, 'open.jsonl'));
      return new Graph(new Log(join(dir, 'open.jsonl'))).facts;
    } catch (error) {
      throw new MachineError('That save point could not be read', { cause: error });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

// Save points the replica makes by itself: before a risky act, and once a day. The record of them is on disk, so the
// windows hold across restarts.
// After a nightly save fails, the next try waits this long, so a refusing machine is not asked every tick.
const RETRY_MS = 60 * 60 * 1000;

export class SavePoints {
  #making = null;
  #failedAt = null;

  constructor({ machine, log, now = () => new Date() }) {
    Object.assign(this, { machine, log, now });
  }

  #recent(windowMs, at) {
    const last = this.log.records.at(-1);
    return last && at - new Date(last.at) < windowMs ? last : null;
  }

  // At most one automatic save point in ten minutes: acts that close together share the one before the first.
  async before(reason) {
    if (this.#making) return this.#making;
    const at = this.now();
    const recent = this.#recent(WINDOW_MS, at);
    return recent ? recent.point : this.#make('before', `Before: ${reason}`, at);
  }

  // Null when an automatic one was made in the last 24 hours.
  async nightly(now = this.now()) {
    if (this.#making || this.#recent(DAY_MS, now) || (this.#failedAt && now - this.#failedAt < RETRY_MS)) return null;
    try {
      const point = await this.#make('nightly', 'Nightly', now);
      this.#failedAt = null;
      return point;
    } catch (error) {
      this.#failedAt = now;
      throw error;
    }
  }

  // Two acts at once must not make two save points, so the second waits on the first.
  #make(kind, comment, at) {
    this.#making = this.machine.save(comment).then((point) => {
      this.log.append({ at: at.toISOString(), kind, point });
      if (this.log.records.length > KEEP_SAVES) this.log.rewrite(this.log.records.slice(-KEEP_SAVES));
      return point;
    }).finally(() => {
      this.#making = null;
    });
    return this.#making;
  }
}
