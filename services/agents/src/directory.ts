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

/** The API keeps no table of which agent is whose; this directory is that record (one agent per user, D2). */
export async function findByUser(db: D1Database, userId: string): Promise<DirectoryEntry | null> {
  const row = await db.prepare("SELECT name, user_id, state FROM agents WHERE user_id = ?1").bind(userId).first();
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
 * The UNIQUE constraints on the table hold the same rule if this statement were ever changed.
 */
export async function claimName(db: D1Database, name: string, userId: string, at: string): Promise<Claim> {
  const inserted = await db
    .prepare(
      `INSERT INTO agents (name, user_id, state, created_at, updated_at)
       SELECT ?1, ?2, 'creating', ?3, ?3
       WHERE NOT EXISTS (SELECT 1 FROM agents WHERE name = ?1 OR user_id = ?2)`,
    )
    .bind(name, userId, at)
    .run();
  if (inserted.meta.changes === 1) return { kind: "claimed" };

  const { results } = await db
    .prepare("SELECT name, user_id, state FROM agents WHERE name = ?1 OR user_id = ?2")
    .bind(name, userId)
    .run();
  const entries = results.map(parseEntry);
  const own = entries.find((entry) => entry.userId === userId);
  if (own !== undefined) {
    return own.name === name && own.state === "creating" ? { kind: "resume" } : { kind: "user_has_agent", name: own.name };
  }
  // Either another user holds the name, or the conflicting row was released between the two statements by a failed
  // create. Refusing is safe in both cases; in the second the caller can simply try again.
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
