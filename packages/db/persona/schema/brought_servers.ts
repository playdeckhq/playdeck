import { sql } from 'drizzle-orm';
import { bigint, boolean, check, index, jsonb, pgTable, text, unique, uuid } from 'drizzle-orm/pg-core';
import { authUsers, fk, jsonbDefault, serviceRolePolicy, tstz } from '../../lib/shared';

// owner: persona. Outside MCP servers an owner brought in, whose tools their persona may use, asking the owner before
// every call (services/api/agent/brought_servers.py, mcp/tools/brought_tools.py). Each call is a pending_approvals row
// and a receipt; this table holds only the server, what it said about itself, and the owner's rule.
//
// RLS is on with no policy for browser roles: the owner reads and changes their servers through the API
// (api/brought_servers.py).
export const broughtServers = pgTable(
  'brought_servers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    // The MCP endpoint over streamable HTTP. https only: the API reaches no other kind of address.
    url: text('url').notNull(),
    host: text('host').notNull(),
    // What the server calls itself in its initialize answer. Its own words, shown as such.
    name: text('name').notNull(),
    title: text('title'),
    serverVersion: text('server_version'),
    protocolVersion: text('protocol_version').notNull(),
    // The tools it listed, cleaned and cut to size: name, title, description, input_schema, hints.
    tools: jsonb('tools').notNull().default(jsonbDefault('[]')),
    // Who stands behind it when it was last checked: level, summary, what Concordium says, what others assert.
    standing: jsonb('standing').notNull().default(jsonbDefault('{}')),
    // 'ask': the owner approves every call. The only rule for now.
    rule: text('rule').notNull().default('ask'),
    // Millionths of a CCD. Paid tools are refused while it is 0, and buying stays with the persona's budgets.
    spendLimitMicroCcd: bigint('spend_limit_micro_ccd', { mode: 'bigint' }).notNull().default(sql`0`),
    enabled: boolean('enabled').notNull().default(true),
    checkedAt: tstz('checked_at'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at'),
    // The owner's sign-in when the server asks for one (agent/outside_sign_in.py). Tokens and secret are sealed.
    signIn: jsonb('sign_in'),
    signInTokens: text('sign_in_tokens'),
    signInClientSecret: text('sign_in_client_secret'),
  },
  (t) => [
    fk('brought_servers_user_id_fkey', t.userId, authUsers.id, 'cascade'),
    unique('brought_servers_user_url_key').on(t.userId, t.url),
    check('brought_servers_url_check', sql`${t.url} like 'https://%' and char_length(${t.url}) <= 2048`),
    check('brought_servers_rule_check', sql`${t.rule} in ('ask')`),
    check('brought_servers_spend_check', sql`${t.spendLimitMicroCcd} >= 0`),
    check('brought_servers_sign_in_tokens_sealed_check', sql`${t.signInTokens} is null or ${t.signInTokens} like 'enc:v1:%'`),
    check('brought_servers_sign_in_client_secret_sealed_check', sql`${t.signInClientSecret} is null or ${t.signInClientSecret} like 'enc:v1:%'`),
    index('brought_servers_user_idx').on(t.userId, t.createdAt.desc().nullsFirst()),
    serviceRolePolicy('brought_servers', { withCheck: true }),
  ],
);
