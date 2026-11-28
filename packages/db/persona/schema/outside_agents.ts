import { sql } from 'drizzle-orm';
import { check, index, pgTable, text, unique, uuid } from 'drizzle-orm/pg-core';
import { authUsers, fk, isOwner, publicPolicy, serviceRolePolicy, tstz } from '../../lib/shared';

// owner: persona. Agents a user brought to Concordium from the "Bring your agent" page
// (services/api/agent/concordium/outside_agents.py): an agent of their own, not their persona, whose key they bound
// to their Concordium account and registered in the Agent Registry. The chain is the record of ownership and state;
// a row says only which agents the user brought here, and holds the Agent Card when Playdeck serves it for them.
// The API writes through the service role; the owner reads their own rows through RLS.

export const outsideAgents = pgTable(
  'outside_agents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    network: text('network').notNull().default('testnet'),
    // The agent's number in the Agent Registry (CIS-8004) and its token address, the badge.
    tokenId: text('token_id').notNull(),
    badge: text('badge').notNull(),
    // The key bound in the Key Registry (CIS-8): its CAIP-2 label, type, public half and address.
    keyNamespace: text('key_namespace').notNull(),
    keyType: text('key_type').notNull(),
    publicKeyHex: text('public_key_hex').notNull(),
    address: text('address').notNull(),
    name: text('name').notNull(),
    cardUrl: text('card_url').notNull(),
    cardHash: text('card_hash').notNull(),
    // The card's exact bytes when Playdeck serves it. Null when the user serves the card at their own address.
    cardText: text('card_text'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    fk('outside_agents_user_id_fkey', t.userId, authUsers.id, 'cascade'),
    unique('outside_agents_network_token_key').on(t.network, t.tokenId),
    index('outside_agents_user_idx').on(t.userId),
    check('outside_agents_name_check', sql`char_length(${t.name}) between 1 and 80`),
    check('outside_agents_card_hash_check', sql`${t.cardHash} ~ '^[0-9a-f]{64}$'`),
    publicPolicy('Users read own outside agents', { for: 'select', using: isOwner('user_id') }),
    serviceRolePolicy('outside_agents'),
  ],
);
