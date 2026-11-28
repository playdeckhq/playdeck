import { sql } from 'drizzle-orm';
import { check, index, integer, pgTable, text, unique, uuid } from 'drizzle-orm/pg-core';
import { authUsers, fk, serviceRolePolicy, tstz } from '../../lib/shared';

// owner: persona. Each owner's memory key, sealed by the vault (services/vault) and read by
// services/api/agent/sealed_memory.py. Only the vault can open `wrapped`; this table never holds the key itself.
// Rows of persona_memory_vectors sealed under it start with "vault:". A wipe deletes the row, so memory sealed
// before the wipe can never be opened again.
//
// RLS is on with no policy for browser roles: only the API reads and writes this table.
export const personaMemoryKeys = pgTable(
  'persona_memory_keys',
  {
    userId: uuid('user_id').primaryKey(),
    wrapped: text('wrapped').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    fk('persona_memory_keys_user_id_fkey', t.userId, authUsers.id, 'cascade'),
    serviceRolePolicy('persona_memory_keys', { withCheck: true }),
  ],
);

// owner: persona. Lessons about how the owner writes, learned from their edits to the persona's drafts
// (services/api/agent/persona_voice.py). A lesson starts "proposed" and is used at once; the owner keeps it, or
// removes it so it is never used or proposed again. `rule` names the habit and never carries the owner's words;
// the lesson's words and the edits that show it are in `sealed`, encrypted with the owner's memory key.
//
// RLS is on with no policy for browser roles: only the API reads and writes this table.
export const personaLessons = pgTable(
  'persona_lessons',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id').notNull(),
    rule: text('rule').notNull(),
    status: text('status').notNull().default('proposed'),
    // How many of the owner's approvals show the habit.
    evidence: integer('evidence').notNull().default(0),
    sealed: text('sealed').notNull(),
    firstSeen: tstz('first_seen').notNull().defaultNow(),
    lastSeen: tstz('last_seen').notNull().defaultNow(),
    // When the owner kept or removed it. Null while it is proposed.
    decidedAt: tstz('decided_at'),
  },
  (t) => [
    fk('persona_lessons_user_id_fkey', t.userId, authUsers.id, 'cascade'),
    unique('persona_lessons_user_rule_key').on(t.userId, t.rule),
    index('persona_lessons_user_first_seen_idx').on(t.userId, t.firstSeen.desc().nullsFirst()),
    check('persona_lessons_status_check', sql`${t.status} in ('proposed', 'kept', 'removed')`),
    check('persona_lessons_evidence_check', sql`${t.evidence} >= 0`),
    serviceRolePolicy('persona_lessons', { withCheck: true }),
  ],
);
