import { bigint, index, pgTable, text } from 'drizzle-orm/pg-core';
import { serviceRolePolicy, tstz } from '../../lib/shared';

// owner: persona (written and read by the gateway only). The gate's record, one line per row.
//
// On a server with a disk the gateway appends its record to a file: one JSON line per gate decision, witness or
// anchor, each line naming the hash of the one before it. A container on a managed platform keeps no disk between
// runs, so there the same lines go here instead. The gateway reads a log back in `position` order and gets the
// exact text it would have read from the file, so the hashing and the anchoring do not know the difference.
//
// `name` tells the logs apart (the receipts and their anchors are two logs, as they are two files). RLS is on
// with no policy for browser roles: only the gateway, with the service role, reads and writes this table.
export const gateLog = pgTable(
  'gate_log',
  {
    position: bigint('position', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    name: text('name').notNull(),
    line: text('line').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [index('gate_log_name_position_idx').on(t.name, t.position), serviceRolePolicy('gate_log', { withCheck: true })],
);
