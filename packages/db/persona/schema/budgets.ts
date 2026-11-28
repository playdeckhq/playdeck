import { sql } from 'drizzle-orm';
import { bigint, boolean, check, index, jsonb, pgTable, text, unique, uuid } from 'drizzle-orm/pg-core';
import { authUsers, fk, isOwner, publicPolicy, serviceRolePolicy, tstz } from '../../lib/shared';

// owner: persona. Spending inside limits (services/api/agent/budgets.py): budgets the owner gives their persona,
// each spend the persona asks for, and the passkeys the owner approves spends with. The API writes through the
// service role; the owner reads their own rows through RLS.

export const personaBudgets = pgTable(
  'persona_budgets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    name: text('name').notNull(),
    taskId: text('task_id'),
    // Whole micro CCD. 1,000 CCD is the most a budget may hold in this build.
    capMicroCcd: bigint('cap_micro_ccd', { mode: 'bigint' }).notNull(),
    asset: text('asset').notNull().default('CCD'),
    // Accounts or hosts the persona may pay from this budget. Empty: any seller that passes verified_only.
    payees: text('payees').array().notNull().default(sql`'{}'::text[]`),
    verifiedOnly: boolean('verified_only').notNull().default(true),
    // A spend at or below this is paid without a passkey tap. Zero: every spend waits for a tap.
    askAboveMicroCcd: bigint('ask_above_micro_ccd', { mode: 'bigint' }).notNull().default(sql`0`),
    endsAt: tstz('ends_at').notNull(),
    status: text('status').notNull().default('active'),
    hash: text('hash').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    fk('persona_budgets_user_id_fkey', t.userId, authUsers.id, 'cascade'),
    index('persona_budgets_user_idx').on(t.userId, t.status, t.endsAt),
    check('persona_budgets_name_check', sql`char_length(${t.name}) between 1 and 80`),
    check('persona_budgets_cap_micro_ccd_check', sql`${t.capMicroCcd} between 1 and 1000000000`),
    check('persona_budgets_asset_check', sql`${t.asset} in ('CCD', 'EUDemo')`),
    check('persona_budgets_ask_above_micro_ccd_check', sql`${t.askAboveMicroCcd} >= 0`),
    check('persona_budgets_status_check', sql`${t.status} in ('active', 'paused', 'revoked')`),
    publicPolicy('Users read own budgets', { for: 'select', using: isOwner('user_id') }),
    serviceRolePolicy('persona_budgets'),
  ],
);

export const personaSpendRequests = pgTable(
  'persona_spend_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    budgetId: uuid('budget_id'),
    url: text('url').notNull(),
    host: text('host').notNull(),
    payee: text('payee').notNull(),
    // The persona's own account, once paying starts. The facilitator's check finds a persona's spends by it.
    payer: text('payer'),
    asset: text('asset').notNull().default('CCD'),
    amountMicroCcd: bigint('amount_micro_ccd', { mode: 'bigint' }).notNull(),
    // The canonical spend request and its sha256: what the owner's passkey signs, and the vault re-checks.
    request: jsonb('request').notNull(),
    hash: text('hash').notNull(),
    status: text('status').notNull().default('pending'),
    expiresAt: tstz('expires_at').notNull(),
    approval: jsonb('approval'),
    passkeyId: text('passkey_id'),
    approvedAt: tstz('approved_at'),
    receiptHash: text('receipt_hash'),
    txHash: text('tx_hash'),
    memo: text('memo'),
    resultBody: text('result_body'),
    deliveredAt: tstz('delivered_at'),
    error: text('error'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    fk('persona_spend_requests_user_id_fkey', t.userId, authUsers.id, 'cascade'),
    fk('persona_spend_requests_budget_id_fkey', t.budgetId, personaBudgets.id, 'set null'),
    unique('persona_spend_requests_hash_key').on(t.hash),
    index('persona_spend_requests_user_idx').on(t.userId, t.createdAt.desc().nullsFirst()),
    index('persona_spend_requests_budget_idx').on(t.budgetId, t.status),
    index('persona_spend_requests_payer_idx').on(t.payer, t.status),
    check('persona_spend_requests_amount_micro_ccd_check', sql`${t.amountMicroCcd} > 0`),
    check(
      'persona_spend_requests_status_check',
      sql`${t.status} in ('pending', 'approved', 'paying', 'paid', 'declined', 'refused', 'expired', 'failed')`,
    ),
    publicPolicy('Users read own spend requests', { for: 'select', using: isOwner('user_id') }),
    serviceRolePolicy('persona_spend_requests'),
  ],
);

export const personaPasskeys = pgTable(
  'persona_passkeys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    credentialId: text('credential_id').notNull(),
    // COSE public key, base64url, as WebAuthn registration returned it.
    publicKey: text('public_key').notNull(),
    signCount: bigint('sign_count', { mode: 'bigint' }).notNull().default(sql`0`),
    rpId: text('rp_id').notNull(),
    transports: text('transports').array().notNull().default(sql`'{}'::text[]`),
    label: text('label').notNull().default('This device'),
    inVault: boolean('in_vault').notNull().default(false),
    createdAt: tstz('created_at').notNull().defaultNow(),
    lastUsedAt: tstz('last_used_at'),
  },
  (t) => [
    fk('persona_passkeys_user_id_fkey', t.userId, authUsers.id, 'cascade'),
    unique('persona_passkeys_credential_id_key').on(t.credentialId),
    index('persona_passkeys_user_idx').on(t.userId),
    publicPolicy('Users read own passkeys', { for: 'select', using: isOwner('user_id') }),
    serviceRolePolicy('persona_passkeys'),
  ],
);
