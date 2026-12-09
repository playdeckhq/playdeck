/**
 * Power follows proof (plan section 2.2). The API's `level_of` decides an owner's level; the body only stores the
 * last level the API gave it and refuses what that level does not allow.
 */

export const LEVELS = ["visitor", "verified", "facts", "off"] as const;
export type Level = (typeof LEVELS)[number];
/** Every level except `off`, which is not a rung on the ladder but the end of the agent. */
export type LiveLevel = Exclude<Level, "off">;

const RANK: Readonly<Record<LiveLevel, number>> = { visitor: 0, verified: 1, facts: 2 };

const LEVEL_SET: ReadonlySet<string> = new Set(LEVELS);

function isLevel(value: string): value is Level {
  return LEVEL_SET.has(value);
}

export function parseLevel(value: unknown): Level | null {
  return typeof value === "string" && isLevel(value) ? value : null;
}

export function isAtLeast(level: LiveLevel, needed: LiveLevel): boolean {
  return RANK[level] >= RANK[needed];
}

export function lowerOf(a: LiveLevel, b: LiveLevel): LiveLevel {
  return RANK[a] <= RANK[b] ? a : b;
}

/**
 * What each power needs. Plan section 2.2 and decision D5: a verified owner gets the computer (network Off or
 * Packages), schedules and mail in; mail out, the open web and the remote browser need facts proved, because the more
 * harm a power can do, the stronger the proof that an accountable adult stands behind it. `mail_in` is a known
 * sender's mail waking the brain; mail is still taken in and kept for the owner below it.
 */
export const POWERS = {
  computer_run: "verified",
  schedule_wake: "verified",
  mail_in: "verified",
  channel_in: "verified",
  // Putting an item up for sale, or back on sale (MARKET-SPEC section 4): only an owner Concordium verified sells.
  market_sell: "verified",
  open_web: "facts",
  mail_out: "facts",
  browser: "facts",
} as const satisfies Record<string, LiveLevel>;
export type Power = keyof typeof POWERS;

export type Refusal = "missing" | "off" | "stopped" | "level";

export type GuardResult =
  | { readonly allowed: true; readonly level: LiveLevel }
  | { readonly allowed: false; readonly reason: Refusal; readonly level: Level | null };

/** What the guard needs to know about a body. `off` is true exactly when `level` is "off". */
export interface BodySnapshot {
  readonly level: Level;
  readonly stopped: boolean;
  readonly off: boolean;
}

/** The answer of one re-check against the API. A failure carries why, never a level. */
export type LevelReading =
  | { readonly ok: true; readonly level: Level }
  | { readonly ok: false; readonly reason: string; readonly cause?: unknown };

/**
 * The level to judge a power by. Without a reading it is the stored level. A good reading replaces it, up or down:
 * the API is the one place that decides. A failed reading never raises anything, and for powers that need facts it
 * drops to visitor (plan section 7, "Re-check before every wake, run and send": fail closed).
 */
function levelFor(stored: LiveLevel, needed: LiveLevel, reading: LevelReading | undefined): Level {
  if (reading === undefined) return stored;
  if (reading.ok) return reading.level;
  return needed === "facts" ? lowerOf(stored, "visitor") : stored;
}

/** Decide one power for one body. Pure, so every path (HTTP route, schedule, channel) gets the same answer. */
export function decide(state: BodySnapshot | null, power: Power, reading?: LevelReading): GuardResult {
  if (state === null) return { allowed: false, reason: "missing", level: null };
  if (state.off || state.level === "off") return { allowed: false, reason: "off", level: "off" };
  if (state.stopped) return { allowed: false, reason: "stopped", level: state.level };
  const needed = POWERS[power];
  const level = levelFor(state.level, needed, reading);
  if (level === "off") return { allowed: false, reason: "off", level };
  if (!isAtLeast(level, needed)) return { allowed: false, reason: "level", level };
  return { allowed: true, level };
}
