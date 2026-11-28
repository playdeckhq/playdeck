import { sql } from 'drizzle-orm';
import { check, index, jsonb, pgTable, text, unique, uuid } from 'drizzle-orm/pg-core';
import { authUsers, fk, jsonbDefault, serviceRolePolicy, tstz } from '../../lib/shared';

// owner: persona. Other people's agents an owner let reach their persona with a bearer token
// (services/api/agent/agent_peers.py). Only the token's SHA-256 is kept. The token the peer's agent issued back,
// for calling it, is kept encrypted by the API (services/token_crypto.py).
//
// RLS is on with no policy for browser roles: the owner reads and changes their peers through the API
// (api/agent_peers.py), which never hands out a hash or a stored token.
export const agentPeers = pgTable(
  'agent_peers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    name: text('name').notNull(),
    // SHA-256 of the bearer token, in hex. The token itself is shown to the owner once and never stored.
    tokenHash: text('token_hash').notNull(),
    // The token's last four characters, so the owner can tell their tokens apart.
    tokenHint: text('token_hint').notNull().default(''),
    // What the peer may ask for: can_request_meetings, can_query_availability.
    permissions: jsonb('permissions').notNull().default(jsonbDefault('{}')),
    // The peer's own agent card, when the owner wants their persona to be able to message it.
    cardUrl: text('card_url'),
    // The token the peer's agent issued to this persona, encrypted ("enc:v1:...").
    outboundToken: text('outbound_token'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    lastUsedAt: tstz('last_used_at'),
    revokedAt: tstz('revoked_at'),
  },
  (t) => [
    fk('agent_peers_user_id_fkey', t.userId, authUsers.id, 'cascade'),
    unique('agent_peers_token_hash_key').on(t.tokenHash),
    // A SHA-256 in lower-case hex: 64 characters of 0-9 and a-f.
    check('agent_peers_token_hash_check', sql`${t.tokenHash} ~ '^[0-9a-f]{64}$'`),
    check('agent_peers_name_check', sql`char_length(${t.name}) between 1 and 80`),
    index('agent_peers_user_idx').on(t.userId, t.createdAt.desc().nullsFirst()),
    index('agent_peers_user_card_idx').on(t.userId, t.cardUrl).where(sql`revoked_at IS NULL`),
    serviceRolePolicy('agent_peers', { withCheck: true }),
  ],
);
