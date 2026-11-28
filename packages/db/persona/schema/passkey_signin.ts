import { bigint, index, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { authUsers, fk, serviceRolePolicy, tstz } from '../../lib/shared';

// owner: persona. One row for each question handed to a device's passkey, kept until it is answered or runs out.
//
// The row is marked used in the same statement that reads it, so a copy of an answer cannot be played back. Only the
// question's hash is kept. What it was for decides what its answer may do, so it is here and not taken from the browser.
//
// RLS is on with no policy for browser roles: only the API reads and writes this table.
export const passkeySigninChallenges = pgTable(
  'passkey_signin_challenges',
  {
    challengeHash: text('challenge_hash').primaryKey(),
    // "new" makes a user, "enter" signs one in.
    purpose: text('purpose').notNull(),
    expiresAt: tstz('expires_at').notNull(),
    usedAt: tstz('used_at'),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('passkey_signin_challenges_expires_idx').on(t.expiresAt),
    serviceRolePolicy('passkey_signin_challenges', { withCheck: true }),
  ],
);

// owner: persona. The passkeys people sign in with, and which user each one is.
//
// Not persona_passkeys: those approve payments and are added by someone already signed in.
//
// RLS is on with no policy for browser roles: only the API reads and writes this table.
export const signinPasskeys = pgTable(
  'signin_passkeys',
  {
    // As the device made it, in base64url.
    credentialId: text('credential_id').primaryKey(),
    userId: uuid('user_id').notNull(),
    // The passkey's public key as WebAuthn sends it (COSE), in base64url.
    publicKey: text('public_key').notNull(),
    signCount: bigint('sign_count', { mode: 'number' }).notNull().default(0),
    createdAt: tstz('created_at').notNull().defaultNow(),
    lastUsedAt: tstz('last_used_at'),
  },
  (t) => [
    fk('signin_passkeys_user_id_fkey', t.userId, authUsers.id, 'cascade'),
    index('signin_passkeys_user_idx').on(t.userId),
    // How many were made in the last day is counted before another is.
    index('signin_passkeys_created_idx').on(t.createdAt),
    serviceRolePolicy('signin_passkeys', { withCheck: true }),
  ],
);
