import { boolean, index, pgTable, primaryKey, text } from 'drizzle-orm/pg-core';
import { serviceRolePolicy, tstz } from '../../lib/shared';

// owner: persona. What agents on Concordium say about themselves, so they can be found by it.
//
// Concordium's Agent Registry says who owns an agent and where its card is, and pins the card's hash. It cannot be
// searched by what a card says. This table is the API's own copy of the cards it has read: one row per agent, with
// the card's words kept only when the bytes hashed to the value on chain. A card that could not be read, or that is
// not the one its owner pinned, has a row with the reason and no words, so nothing unpinned is ever searched.
//
// Everything here is public: it is read from a public chain and from public addresses. RLS is on with no policy
// for browser roles all the same, because only the API has a reason to read or write it.
export const concordiumAgentCards = pgTable(
  'concordium_agent_cards',
  {
    network: text('network').notNull(),
    // The agent's number in the Agent Registry. Text, because it is a u64 on chain.
    number: text('number').notNull(),
    ownerAccount: text('owner_account').notNull(),
    cardUrl: text('card_url'),
    // SHA-256 of the card, as pinned on chain. A card is read again only when this changes.
    cardHash: text('card_hash'),
    // The agent's status as the registry last listed it. "Unlisted" once it is no longer among the active ones.
    status: text('status').notNull(),
    // True only when the fetched bytes hashed to card_hash. Only then are the words below filled in.
    verified: boolean('verified').notNull().default(false),
    name: text('name'),
    description: text('description'),
    skills: text('skills').array(),
    // Where the card says the agent takes requests, when that is an https address.
    a2aUrl: text('a2a_url'),
    // Name, description and skills in lower case, joined. What a search looks through.
    haystack: text('haystack'),
    // Why the card has no words here, when it has none.
    problem: text('problem'),
    checkedAt: tstz('checked_at').notNull(),
  },
  (t) => [
    primaryKey({ name: 'concordium_agent_cards_pkey', columns: [t.network, t.number] }),
    index('concordium_agent_cards_checked_idx').on(t.network, t.checkedAt),
    serviceRolePolicy('concordium_agent_cards', { withCheck: true }),
  ],
);
