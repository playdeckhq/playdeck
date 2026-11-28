import { sql } from 'drizzle-orm';
import { bigint, boolean, check, index, integer, pgTable, text, unique, uuid } from 'drizzle-orm/pg-core';
import { authUsers, fk, serviceRolePolicy, tstz } from '../../lib/shared';

// owner: persona. Gate URLs: the Playdeck door in front of an address an owner chose (services/api/agent/gates.py,
// served by services/gateway/src/gateurl.ts at https://gate.playdeck.co/g/<slug>).
//
// RLS is on with no policy for browser roles: the owner reads and changes their gates through the API
// (api/gates.py), which never hands out a secret after the one time it is made.
export const agentGates = pgTable(
  'agent_gates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    // The gate's address: twelve lower-case letters and digits, random, so a gate cannot be found by guessing.
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    // What is behind the gate: an A2A agent, an MCP server over streamable HTTP, or a plain web or JSON endpoint.
    kind: text('kind').notNull(),
    // Where requests are sent on to. For an A2A agent, the JSON-RPC endpoint its card names.
    targetUrl: text('target_url').notNull(),
    // The A2A agent's own card, which the gate serves with its address rewritten.
    cardUrl: text('card_url'),
    // Who may pass: 'verified' (agents with a verified owner on Concordium) or 'public' (anyone, counted per caller).
    access: text('access').notNull().default('verified'),
    publicPerMinute: integer('public_per_minute').notNull().default(10),
    // Stored and shown, not charged yet. Millionths of a CCD, like persona_concordium's call price.
    priceMicroCcd: bigint('price_micro_ccd', { mode: 'bigint' }),
    // The secret the gate adds to every request it sends on, encrypted by the API ("enc:v1:..."). The gateway must
    // send it as it is, so it cannot be kept as a hash.
    secret: text('secret').notNull(),
    // The secret's last four characters, so the owner can tell which one their agent holds.
    secretHint: text('secret_hint').notNull().default(''),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at'),
  },
  (t) => [
    fk('agent_gates_user_id_fkey', t.userId, authUsers.id, 'cascade'),
    unique('agent_gates_slug_key').on(t.slug),
    // Lower-case letters and digits, 8 to 32 of them: the form the gateway routes.
    check('agent_gates_slug_check', sql`${t.slug} ~ '^[a-z0-9]{8,32}$'`),
    check('agent_gates_name_check', sql`char_length(${t.name}) between 1 and 80`),
    check('agent_gates_kind_check', sql`${t.kind} in ('a2a', 'mcp', 'web')`),
    check('agent_gates_access_check', sql`${t.access} in ('verified', 'public')`),
    check('agent_gates_target_check', sql`${t.targetUrl} like 'https://%'`),
    check('agent_gates_per_minute_check', sql`${t.publicPerMinute} between 1 and 600`),
    check('agent_gates_price_check', sql`${t.priceMicroCcd} is null or ${t.priceMicroCcd} between 1 and 1000000000`),
    index('agent_gates_user_idx').on(t.userId, t.createdAt.desc().nullsFirst()),
    serviceRolePolicy('agent_gates', { withCheck: true }),
  ],
);
