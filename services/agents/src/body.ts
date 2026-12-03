import { Agent, type Connection } from "agents";
import { CAP_POWER, DAILY_CAPS, utcDay, type CapKind } from "./caps";
import type { Env } from "./env";
import { HttpLevelSource, type LevelSource } from "./level-source";
import {
  decide,
  parseLevel,
  type BodySnapshot,
  type GuardResult,
  type Level,
  type LiveLevel,
  type Power,
  type Refusal,
} from "./levels";
import { logInfo } from "./log";

/*
 * Schema of each body's own SQLite database, one list of statements per version. A version is never edited after it
 * ships; later stages append a new list (S2 the computer, S4 mail, S6 channels, S9 schedules).
 */
const MIGRATIONS: readonly (readonly string[])[] = [
  [
    // One row: who owns this agent, the last level the API gave, and the two switches. `off` and level 'off' always
    // agree, and the database refuses a row where they do not.
    `CREATE TABLE body_state (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       name TEXT NOT NULL,
       user_id TEXT NOT NULL,
       level TEXT NOT NULL CHECK (level IN ('visitor', 'verified', 'facts', 'off')),
       stopped INTEGER NOT NULL DEFAULT 0 CHECK (stopped IN (0, 1)),
       off INTEGER NOT NULL DEFAULT 0 CHECK (off IN (0, 1)),
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       CHECK ((off = 1) = (level = 'off'))
     )`,
    `CREATE TABLE caps (
       day TEXT NOT NULL,
       kind TEXT NOT NULL,
       used INTEGER NOT NULL CHECK (used >= 0),
       PRIMARY KEY (day, kind)
     )`,
    // Mail lands here in S4. `from_address`, not `from`, because FROM is an SQL keyword every query would have to quote.
    `CREATE TABLE mailbox (
       id TEXT PRIMARY KEY,
       received_at INTEGER NOT NULL,
       from_address TEXT NOT NULL,
       subject TEXT NOT NULL,
       body_ref TEXT NOT NULL,
       status TEXT NOT NULL CHECK (status IN ('held', 'known', 'done'))
     )`,
    // Placeholders, so later stages add columns to tables that already exist on every body.
    `CREATE TABLE schedules (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL)`,
    `CREATE TABLE channels (kind TEXT PRIMARY KEY, created_at INTEGER NOT NULL)`,
  ],
];

/* Usage rows older than this are deleted on the next write; caps only ever read today's row. */
const CAPS_KEPT_DAYS = 31;
const DAY_MS = 86_400_000;

function migrate(storage: DurableObjectStorage): void {
  storage.transactionSync(() => {
    storage.sql.exec("CREATE TABLE IF NOT EXISTS body_schema (version INTEGER NOT NULL)");
    const row = storage.sql.exec("SELECT version FROM body_schema").toArray()[0];
    const current = typeof row?.["version"] === "number" ? row["version"] : 0;
    if (row === undefined) storage.sql.exec("INSERT INTO body_schema (version) VALUES (0)");
    for (let version = current; version < MIGRATIONS.length; version += 1) {
      for (const statement of MIGRATIONS[version] ?? []) storage.sql.exec(statement);
    }
    if (current < MIGRATIONS.length) storage.sql.exec("UPDATE body_schema SET version = ?", MIGRATIONS.length);
  });
}

interface BodyState extends BodySnapshot {
  readonly name: string;
  readonly userId: string;
}

function parseState(row: Record<string, SqlStorageValue>): BodyState {
  const { name, user_id: userId, level, stopped, off } = row;
  const parsedLevel = parseLevel(level);
  if (typeof name !== "string" || typeof userId !== "string" || parsedLevel === null) {
    throw new Error("body_state row has an unexpected shape");
  }
  return { name, userId, level: parsedLevel, stopped: stopped === 1, off: off === 1 };
}

export interface CapUsage {
  readonly used: number;
  readonly cap: number;
  readonly remaining: number;
}

export interface BodyView {
  readonly name: string;
  readonly level: Level;
  readonly stopped: boolean;
  readonly off: boolean;
  readonly capsDay: string;
  readonly caps: Readonly<Record<CapKind, CapUsage>>;
}

export interface InitInput {
  readonly name: string;
  readonly userId: string;
  readonly level: LiveLevel;
  readonly now: number;
}

export type InitResult = { readonly ok: true } | { readonly ok: false; readonly reason: "other_owner" | "off" };

/** Who the directory says an agent belongs to. */
export interface BodyOwner {
  readonly name: string;
  readonly userId: string;
}

export type SwitchOffResult = { readonly ok: true } | { readonly ok: false; readonly reason: "other_owner" };

export type SwitchResult<T> = ({ readonly ok: true } & T) | { readonly ok: false; readonly reason: "missing" | "off" };

export type UsageResult =
  | ({ readonly ok: true; readonly day: string } & CapUsage)
  | ({ readonly ok: false; readonly reason: "cap"; readonly day: string } & CapUsage)
  | { readonly ok: false; readonly reason: Refusal };

export interface GuardOptions {
  /** Ask the API for the current level first. On by default: plan section 7 re-checks before every wake, run and send. */
  readonly recheck?: boolean;
}

/**
 * One body per agent, addressed by the agent's name. Reached only through the Worker's own route table over RPC;
 * the Agents SDK's default routes are not mounted, and the HTTP and WebSocket doors of the object itself answer
 * nothing (see onRequest and onConnect).
 */
export class AgentBody extends Agent<Env> {
  /** Replaceable so tests can stand in for the API; production always reads it over the API's service binding. */
  levelSource: LevelSource;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    migrate(ctx.storage);
    this.levelSource = new HttpLevelSource({ api: env.API, apiKey: env.API_KEY });
  }

  // Nothing routes a request to this object's own fetch. If a later change ever did by mistake, it gets nothing.
  override onRequest(): Response {
    return new Response(null, { status: 404 });
  }

  override shouldSendProtocolMessages(): boolean {
    return false;
  }

  override onConnect(connection: Connection): void {
    connection.close(1008, "not found");
  }

  /** Set up the body for its owner, or confirm it is already theirs. Safe to call again with the same input. */
  init(input: InitInput): InitResult {
    return this.ctx.storage.transactionSync((): InitResult => {
      const current = this.#readState();
      if (current !== null) {
        if (current.userId !== input.userId || current.name !== input.name) return { ok: false, reason: "other_owner" };
        if (current.off) return { ok: false, reason: "off" };
        this.#sql("UPDATE body_state SET level = ?, updated_at = ? WHERE id = 1", input.level, input.now);
        return { ok: true };
      }
      this.#sql(
        `INSERT INTO body_state (id, name, user_id, level, stopped, off, created_at, updated_at)
         VALUES (1, ?, ?, ?, 0, 0, ?, ?)`,
        input.name,
        input.userId,
        input.level,
        input.now,
        input.now,
      );
      return { ok: true };
    });
  }

  view(now: number = Date.now()): BodyView | null {
    const state = this.#readState();
    if (state === null) return null;
    const day = utcDay(now);
    const usage = (kind: CapKind): CapUsage => {
      const used = this.#usedOn(day, kind);
      const cap = DAILY_CAPS[kind];
      return { used, cap, remaining: Math.max(0, cap - used) };
    };
    const caps: Record<CapKind, CapUsage> = {
      computer_seconds: usage("computer_seconds"),
      outbound_requests: usage("outbound_requests"),
      mail_sent: usage("mail_sent"),
    };
    return { name: state.name, level: state.level, stopped: state.stopped, off: state.off, capsDay: day, caps };
  }

  /** The API pushes the level `level_of` returned. "off" switches the agent off for good. */
  setLevel(level: Level, now: number = Date.now()): SwitchResult<{ readonly level: Level }> {
    return this.ctx.storage.transactionSync((): SwitchResult<{ readonly level: Level }> => {
      const current = this.#readState();
      if (current === null) return { ok: false, reason: "missing" };
      if (current.off) return level === "off" ? { ok: true, level: "off" } : { ok: false, reason: "off" };
      this.#writeLevel(current, level, now, "api");
      return { ok: true, level };
    });
  }

  /**
   * Off for an agent whose create has not finished. A body that is not set up yet is set up already off, so a create
   * still running finds it off at its init and cannot bring it up. A body set up for another owner is left alone.
   */
  switchOffUnfinished(owner: BodyOwner, now: number = Date.now()): SwitchOffResult {
    return this.ctx.storage.transactionSync((): SwitchOffResult => {
      const current = this.#readState();
      if (current === null) {
        this.#sql(
          `INSERT INTO body_state (id, name, user_id, level, stopped, off, created_at, updated_at)
           VALUES (1, ?, ?, 'off', 0, 1, ?, ?)`,
          owner.name,
          owner.userId,
          now,
          now,
        );
        logInfo("agent_off", { name: owner.name, via: "api_unfinished" });
        return { ok: true };
      }
      if (current.userId !== owner.userId || current.name !== owner.name) return { ok: false, reason: "other_owner" };
      if (!current.off) this.#writeLevel(current, "off", now, "api");
      return { ok: true };
    });
  }

  /** "Stop now": takes effect for the next call, and stays across restarts until resumed. */
  setStopped(stopped: boolean, now: number = Date.now()): SwitchResult<{ readonly stopped: boolean }> {
    return this.ctx.storage.transactionSync((): SwitchResult<{ readonly stopped: boolean }> => {
      const current = this.#readState();
      if (current === null) return { ok: false, reason: "missing" };
      if (current.off) return { ok: false, reason: "off" };
      this.#sql("UPDATE body_state SET stopped = ?, updated_at = ? WHERE id = 1", stopped ? 1 : 0, now);
      if (current.stopped !== stopped) logInfo(stopped ? "agent_stopped" : "agent_resumed", { name: current.name });
      return { ok: true, stopped };
    });
  }

  /**
   * Add `amount` to today's use of one cap, or refuse and add nothing. Runs as one SQLite transaction with no await
   * inside, so two calls at once can never both pass the cap.
   */
  addUsage(kind: CapKind, amount: number, now: number = Date.now()): UsageResult {
    // The Worker validates amounts already; a negative one reaching here would lower the count, so refuse it again.
    if (!Number.isSafeInteger(amount) || amount < 1) throw new RangeError("usage amount must be a positive integer");
    return this.ctx.storage.transactionSync((): UsageResult => {
      const verdict = decide(this.#readState(), CAP_POWER[kind]);
      if (!verdict.allowed) return { ok: false, reason: verdict.reason };
      const day = utcDay(now);
      const used = this.#usedOn(day, kind);
      const cap = DAILY_CAPS[kind];
      if (used + amount > cap) return { ok: false, reason: "cap", day, used, cap, remaining: Math.max(0, cap - used) };
      this.#sql(
        `INSERT INTO caps (day, kind, used) VALUES (?, ?, ?)
         ON CONFLICT (day, kind) DO UPDATE SET used = used + excluded.used`,
        day,
        kind,
        amount,
      );
      this.#sql("DELETE FROM caps WHERE day < ?", utcDay(now - CAPS_KEPT_DAYS * DAY_MS));
      return { ok: true, day, used: used + amount, cap, remaining: cap - used - amount };
    });
  }

  /**
   * The check every action calls before it acts: refuses when the agent is off, stopped, or below the level the power
   * needs. With `recheck` (the default) it first asks the API for the current level, and state is read again after
   * that wait, so a "Stop now" or an off that arrives meanwhile still wins.
   */
  async guard(power: Power, options: GuardOptions = {}): Promise<GuardResult> {
    const state = this.#readState();
    const stored = decide(state, power);
    if (state === null || options.recheck === false) return stored;
    // Off, stopped and missing need no re-check. A stored level that is too low does: the owner may have proved more.
    if (!stored.allowed && stored.reason !== "level") return stored;
    const reading = await this.levelSource.current(state.userId);
    if (reading.ok) this.#applyReading(reading.level);
    return decide(this.#readState(), power, reading);
  }

  #applyReading(level: Level): void {
    this.ctx.storage.transactionSync(() => {
      const current = this.#readState();
      if (current === null || current.off || current.level === level) return;
      this.#writeLevel(current, level, Date.now(), "recheck");
    });
  }

  #writeLevel(current: BodyState, level: Level, now: number, via: "api" | "recheck"): void {
    if (level === "off") {
      this.#sql("UPDATE body_state SET level = 'off', off = 1, updated_at = ? WHERE id = 1", now);
      logInfo("agent_off", { name: current.name, via });
      return;
    }
    this.#sql("UPDATE body_state SET level = ?, updated_at = ? WHERE id = 1", level, now);
    if (current.level !== level) logInfo("agent_level", { name: current.name, from: current.level, to: level, via });
  }

  #readState(): BodyState | null {
    const row = this.ctx.storage.sql
      .exec("SELECT name, user_id, level, stopped, off FROM body_state WHERE id = 1")
      .toArray()[0];
    return row === undefined ? null : parseState(row);
  }

  #usedOn(day: string, kind: CapKind): number {
    const row = this.ctx.storage.sql.exec("SELECT used FROM caps WHERE day = ? AND kind = ?", day, kind).toArray()[0];
    const used = row?.["used"];
    return typeof used === "number" ? used : 0;
  }

  #sql(query: string, ...bindings: SqlStorageValue[]): void {
    this.ctx.storage.sql.exec(query, ...bindings);
  }
}
