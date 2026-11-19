import { index, pgTable, primaryKey, text, uuid } from 'drizzle-orm/pg-core';
import { authUsers, fk, serviceRolePolicy, tstz } from '../../lib/shared';

// owner: persona. One row for each sign-in message handed to a Concordium wallet, kept until it is used or runs out.
//
// Signing in with a wallet goes like this: the API writes a message with a random nonce in it, the wallet signs the
// message, and the gateway checks the signature against the account's keys on chain. This row is what makes a
// signed message good for one sign-in and no more: it is marked used in the same statement that reads it, so a
// copy of a signed message cannot be played back. It also holds the exact message, so the only things taken from
// the browser when it comes back are the nonce and the signature.
//
// RLS is on with no policy for browser roles: only the API reads and writes this table.
export const walletSigninChallenges = pgTable(
  'wallet_signin_challenges',
  {
    // 32 random bytes in hex. It is in the signed message and is the row's key.
    nonce: text('nonce').primaryKey(),
    // The Concordium account the message was written for, as the browser named it.
    account: text('account').notNull(),
    message: text('message').notNull(),
    expiresAt: tstz('expires_at').notNull(),
    // Set once, by the sign-in attempt that used the message. Null until then.
    usedAt: tstz('used_at'),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    // Old rows are cleared by expiry each time a new message is handed out.
    index('wallet_signin_challenges_expires_idx').on(t.expiresAt),
    serviceRolePolicy('wallet_signin_challenges', { withCheck: true }),
  ],
);

// owner: persona. Which user a Concordium account signs in as.
//
// The first time an account signs in, a user is made for it and the pair is written here. From then on the account
// is looked up here and nowhere else. The user's e-mail address plays no part: an account that signs in with a
// wallet has only a placeholder address, and a person may change theirs later without losing their persona.
//
// The same address on testnet and on mainnet is two different accounts with different keys, so the network is part
// of the key. RLS is on with no policy for browser roles: only the API reads and writes this table.
export const walletAccounts = pgTable(
  'wallet_accounts',
  {
    network: text('network').notNull(),
    // The account's own address as the chain has it, in Base58Check. Never one of its aliases.
    account: text('account').notNull(),
    userId: uuid('user_id').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'wallet_accounts_pkey', columns: [t.network, t.account] }),
    fk('wallet_accounts_user_id_fkey', t.userId, authUsers.id, 'cascade'),
    index('wallet_accounts_user_idx').on(t.userId),
    serviceRolePolicy('wallet_accounts', { withCheck: true }),
  ],
);
