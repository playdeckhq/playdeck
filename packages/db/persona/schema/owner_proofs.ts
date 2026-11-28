import { sql } from 'drizzle-orm';
import { check, index, jsonb, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { authUsers, fk, isOwner, publicPolicy, serviceRolePolicy, tstz } from '../../lib/shared';

// owner: persona. Facts an owner proved about themselves with Concordium Verify and Access V1
// (services/api/agent/concordium/owner_proof.py): the request the gate anchored, the wallet's zero-knowledge answer
// and the two anchor transactions. Holds statements and proofs only, never a revealed value. The API writes through
// the service role; the owner reads their own rows through RLS. The public copy is served by the API.

export const ownerProofs = pgTable(
  'owner_proofs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    network: text('network').notNull().default('testnet'),
    badge: text('badge').notNull(),
    ownerAccount: text('owner_account').notNull(),
    // What was asked, and what the anchored statements really carry once the gate has checked them.
    facts: text('facts').array().notNull().default(sql`'{}'::text[]`),
    proves: text('proves').array().notNull().default(sql`'{}'::text[]`),
    status: text('status').notNull().default('pending'),
    request: jsonb('request').notNull(),
    // The request anchor (VRA) and, once finished, the audit record anchor (VAA): register-data transactions.
    requestTx: text('request_tx').notNull(),
    record: jsonb('record'),
    recordTx: text('record_tx'),
    // What the owner writes on the registry entry with setMetadata: record_tx then the request's anchor hash.
    pinValue: text('pin_value'),
    pinTx: text('pin_tx'),
    provedAt: tstz('proved_at'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    fk('owner_proofs_user_id_fkey', t.userId, authUsers.id, 'cascade'),
    index('owner_proofs_user_idx').on(t.userId, t.status, t.provedAt.desc()),
    check('owner_proofs_status_check', sql`${t.status} in ('pending', 'proved', 'withdrawn')`),
    check('owner_proofs_request_tx_check', sql`${t.requestTx} ~ '^[0-9a-f]{64}$'`),
    check('owner_proofs_record_tx_check', sql`${t.recordTx} is null or ${t.recordTx} ~ '^[0-9a-f]{64}$'`),
    check('owner_proofs_proved_check', sql`${t.status} <> 'proved' or (${t.record} is not null and ${t.recordTx} is not null)`),
    publicPolicy('Users read own owner proofs', { for: 'select', using: isOwner('user_id') }),
    serviceRolePolicy('owner_proofs'),
  ],
);
