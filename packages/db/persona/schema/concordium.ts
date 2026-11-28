import { sql } from 'drizzle-orm';
import { bigint, check, pgTable, text, unique, uuid } from 'drizzle-orm/pg-core';
import { authUsers, fk, serviceRolePolicy, tstz } from '../../lib/shared';

// owner: persona. Where a persona stands on Concordium: the key it signs with on another chain, the owner account
// that key is bound to (Key Registry, CIS-8), and its entry in the Agent Registry (CIS-8004).
//
// The chain is the source of truth. These columns hold the last state the API read from it, plus the exact bytes
// of the Agent Card whose hash is pinned there: the card must be served byte for byte, so it is stored as text and
// never rebuilt. RLS is on with no policy for browser roles: only the API reads and writes this table.
export const personaConcordium = pgTable(
  'persona_concordium',
  {
    userId: uuid('user_id').primaryKey(),
    network: text('network').notNull(),
    // CAIP-2 id of the chain the persona's key belongs to, for example eip155:84532.
    keyNamespace: text('key_namespace').notNull(),
    keyAddress: text('key_address').notNull(),
    ownerAccount: text('owner_account'),
    // The agent's number in the Agent Registry. Text, because it is a u64 on chain.
    tokenId: text('token_id'),
    // The agent's token address, which is what a "Verified by Concordium" badge carries.
    badge: text('badge'),
    cardUrl: text('card_url'),
    cardJson: text('card_json'),
    cardHash: text('card_hash'),
    status: text('status').notNull().default('none'),
    // What another agent pays for one call to this persona, in micro CCD (a millionth of a CCD). Null: calls are
    // free. The gateway asks for it before it passes a call on, and it is paid to `owner_account`.
    priceMicroCcd: bigint('price_micro_ccd', { mode: 'bigint' }),
    // The same price in EUDemo, a test euro token with 6 decimals, in its smallest unit. Null: not priced in it.
    priceEudemo: bigint('price_eudemo', { mode: 'bigint' }),
    createdAt: tstz('created_at').defaultNow(),
    updatedAt: tstz('updated_at').defaultNow(),
  },
  (t) => [
    fk('persona_concordium_user_id_fkey', t.userId, authUsers.id, 'cascade'),
    unique('persona_concordium_network_badge_key').on(t.network, t.badge),
    // The steps happen in this order and each needs the one before it: the key is bound, the agent is minted,
    // the card is pinned. `revoked` is the owner's off switch.
    check('persona_concordium_status_check', sql`${t.status} in ('none', 'key_bound', 'registered', 'pinned', 'revoked')`),
    // At least one micro CCD, and at most 1,000 CCD: a price above that is a slip of the hand, not a price.
    check('persona_concordium_price_check', sql`${t.priceMicroCcd} is null or ${t.priceMicroCcd} between 1 and 1000000000`),
    check('persona_concordium_price_eudemo_check', sql`${t.priceEudemo} is null or ${t.priceEudemo} between 1 and 1000000000`),
    serviceRolePolicy('persona_concordium', { withCheck: true }),
  ],
);
