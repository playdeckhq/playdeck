import { sql } from 'drizzle-orm';
import { bigint, check, index, pgTable, text, unique, uuid } from 'drizzle-orm/pg-core';
import { authUsers, fk, serviceRolePolicy, tstz } from '../../lib/shared';

// owner: persona. One row for each thing an owner or their persona decided: an approval given or declined, an app
// connected or removed, something the persona did by a rule.
//
// The rows of one owner form a chain. `seq` counts them from 1, and `hash` is SHA-256 over the hash before it and
// the row's own fields, so a row cannot be changed or dropped without every later hash breaking. What a receipt
// says stays in this table. Only its hash goes to the gateway's record, which is anchored on Concordium every hour
// (services/api/agent/receipts.py writes the rows, services/gateway/src/receipts.ts keeps the record).
//
// RLS is on with no policy for browser roles: only the API reads and writes this table.
export const personaReceipts = pgTable(
  'persona_receipts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    // The receipt's place in its owner's chain, from 1. Unique per owner, which is also what stops two writers
    // from both taking the same place: the second insert fails and is tried again with the next number.
    seq: bigint('seq', { mode: 'bigint' }).notNull(),
    at: tstz('at').notNull(),
    kind: text('kind').notNull(),
    decidedBy: text('decided_by').notNull(),
    outcome: text('outcome').notNull(),
    // One line a person can read: "Sent the pilot terms to Emma Clarke".
    what: text('what').notNull(),
    // The rule that decided it, or why it was refused. Null when the owner decided.
    detail: text('detail'),
    // The app it touched, by the name the app's logo is filed under: gmail, calendar, linkedin, x, telegram, github.
    app: text('app'),
    // What caused the receipt, for example approval:<id>. Unique per owner, so the same cause is never written twice.
    source: text('source'),
    prevHash: text('prev_hash').notNull(),
    hash: text('hash').notNull(),
    // When the gateway's record took this receipt's hash. Null until then.
    witnessedAt: tstz('witnessed_at'),
    createdAt: tstz('created_at').defaultNow(),
  },
  (t) => [
    fk('persona_receipts_user_id_fkey', t.userId, authUsers.id, 'cascade'),
    unique('persona_receipts_user_seq_key').on(t.userId, t.seq),
    unique('persona_receipts_user_source_key').on(t.userId, t.source),
    unique('persona_receipts_hash_key').on(t.hash),
    index('persona_receipts_user_at_idx').on(t.userId, t.at),
    check('persona_receipts_kind_check', sql`${t.kind} in ('decision', 'permission', 'action')`),
    check('persona_receipts_decided_by_check', sql`${t.decidedBy} in ('you', 'rule')`),
    check('persona_receipts_outcome_check', sql`${t.outcome} in ('done', 'declined', 'refused', 'failed')`),
    check('persona_receipts_seq_check', sql`${t.seq} >= 1`),
    serviceRolePolicy('persona_receipts', { withCheck: true }),
  ],
);
