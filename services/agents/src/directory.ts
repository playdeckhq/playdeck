/**
 * The D1 name directory: which name belongs to which user, and whether it is in use. The body (AgentBody) holds the
 * rest. Every write here is a single statement, so D1 runs each one whole or not at all.
 */

export const DIRECTORY_STATES = ["creating", "active", "off"] as const;
export type DirectoryState = (typeof DIRECTORY_STATES)[number];

export interface DirectoryEntry {
  readonly name: string;
  readonly userId: string;
  readonly state: DirectoryState;
}

function parseEntry(row: Record<string, unknown>): DirectoryEntry {
  const { name, user_id: userId, state } = row;
  const knownState = DIRECTORY_STATES.find((known) => known === state);
  if (typeof name !== "string" || typeof userId !== "string" || knownState === undefined) {
    throw new Error("directory row has an unexpected shape");
  }
  return { name, userId, state: knownState };
}

export async function findByName(db: D1Database, name: string): Promise<DirectoryEntry | null> {
  const row = await db.prepare("SELECT name, user_id, state FROM agents WHERE name = ?1").bind(name).first();
  return row === null ? null : parseEntry(row);
}

/**
 * The user's live agent ('creating' or 'active'), or null when they have none; agents that are off are never returned.
 * The API keeps no table of which agent is whose; this directory is that record. The partial unique index
 * `agents_one_live_per_user` allows at most one live row per user, so `first()` cannot pick between two.
 */
export async function findLiveByUser(db: D1Database, userId: string): Promise<DirectoryEntry | null> {
  const row = await db
    .prepare("SELECT name, user_id, state FROM agents WHERE user_id = ?1 AND state != 'off'")
    .bind(userId)
    .first();
  return row === null ? null : parseEntry(row);
}

export type Claim =
  | { readonly kind: "claimed" }
  /** The same user and name, left half made by an earlier create that failed: carry on with it. */
  | { readonly kind: "resume" }
  | { readonly kind: "name_taken" }
  | { readonly kind: "user_has_agent"; readonly name: string };

/**
 * Claim `name` for `userId` in one statement, so two creates at once can never both win, then explain a refusal.
 * A name is free only if no row has it, whatever that row's state: an off agent's name is never handed out again,
 * not even to its own owner. A user is free only if none of their rows is live. The primary key on name and the
 * partial unique index on live rows hold the same rules if this statement were ever changed.
 */
export async function claimName(db: D1Database, name: string, userId: string, at: string): Promise<Claim> {
  const inserted = await db
    .prepare(
      `INSERT INTO agents (name, user_id, state, created_at, updated_at)
       SELECT ?1, ?2, 'creating', ?3, ?3
       WHERE NOT EXISTS (SELECT 1 FROM agents WHERE name = ?1 OR (user_id = ?2 AND state != 'off'))`,
    )
    .bind(name, userId, at)
    .run();
  if (inserted.meta.changes === 1) return { kind: "claimed" };

  const { results } = await db
    .prepare("SELECT name, user_id, state FROM agents WHERE name = ?1 OR (user_id = ?2 AND state != 'off')")
    .bind(name, userId)
    .run();
  const entries = results.map(parseEntry);
  const ownLive = entries.find((entry) => entry.userId === userId && entry.state !== "off");
  if (ownLive !== undefined) {
    return ownLive.name === name && ownLive.state === "creating"
      ? { kind: "resume" }
      : { kind: "user_has_agent", name: ownLive.name };
  }
  // Another user holds the name, or the user's own off agent does, or the conflicting row was released between the
  // two statements by a failed create. Refusing is safe in all three; in the last the caller can simply try again.
  return { kind: "name_taken" };
}

/** Undo a claim this request made, when the body refused to be set up for it. Only a half-made row is removed. */
export async function releaseClaim(db: D1Database, name: string, userId: string): Promise<void> {
  await db
    .prepare("DELETE FROM agents WHERE name = ?1 AND user_id = ?2 AND state = 'creating'")
    .bind(name, userId)
    .run();
}

export async function markActive(db: D1Database, name: string, at: string): Promise<void> {
  await db
    .prepare("UPDATE agents SET state = 'active', updated_at = ?2 WHERE name = ?1 AND state = 'creating'")
    .bind(name, at)
    .run();
}

/** Off is for good: no statement in this package ever moves a row out of 'off'. */
export async function markOff(db: D1Database, name: string, at: string): Promise<void> {
  await db
    .prepare("UPDATE agents SET state = 'off', updated_at = ?2 WHERE name = ?1 AND state != 'off'")
    .bind(name, at)
    .run();
}

export async function isInvited(db: D1Database, userId: string): Promise<boolean> {
  const row = await db.prepare("SELECT 1 AS invited FROM invites WHERE user_id = ?1").bind(userId).first();
  return row !== null;
}

/** Adding an invite twice keeps the first date and takes the newer note. */
export async function addInvite(db: D1Database, userId: string, note: string | null, at: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO invites (user_id, added_at, note) VALUES (?1, ?2, ?3)
       ON CONFLICT (user_id) DO UPDATE SET note = excluded.note`,
    )
    .bind(userId, at, note)
    .run();
}

/** Removing an invite never touches an agent already made with it. */
export async function removeInvite(db: D1Database, userId: string): Promise<boolean> {
  const removed = await db.prepare("DELETE FROM invites WHERE user_id = ?1").bind(userId).run();
  return removed.meta.changes > 0;
}
