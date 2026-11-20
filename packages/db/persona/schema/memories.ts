import { index, pgTable, text, uuid, vector } from 'drizzle-orm/pg-core';
import { authUsers, fk, serviceRolePolicy, tstz } from '../../lib/shared';

// owner: persona. A persona's sealed memory of its owner (services/api/agent/sealed_memory.py).
//
// Mem0 decides what to remember from a chat and keeps it here through our own vector store. Every row's payload
// (the fact itself and Mem0's bookkeeping) is encrypted with AES-256-GCM under a key that belongs to the owner alone,
// before it leaves the API: the database holds ciphertext and an embedding, never the words. Each remember, change
// and forget also leaves a receipt in persona_receipts, anchored on Concordium.
//
// `collection` keeps Mem0's two stores apart: the facts, and the people and things they mention. RLS is on with no
// policy for browser roles: only the API reads and writes this table, and match_persona_memory searches it.
export const personaMemoryVectors = pgTable(
  'persona_memory_vectors',
  {
    id: uuid('id').primaryKey(),
    collection: text('collection').notNull(),
    userId: uuid('user_id').notNull(),
    // bge-m3, multilingual, 1024 dimensions.
    embedding: vector('embedding', { dimensions: 1024 }).notNull(),
    // base64 of a 12-byte nonce followed by the AES-GCM ciphertext of the payload's JSON.
    sealed: text('sealed').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    fk('persona_memory_vectors_user_id_fkey', t.userId, authUsers.id, 'cascade'),
    index('persona_memory_vectors_user_collection_idx').on(t.userId, t.collection),
    serviceRolePolicy('persona_memory_vectors', { withCheck: true }),
  ],
);
