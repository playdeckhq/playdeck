-- The name directory of playdeck-agents. Names, owners and state only: no keys, tokens or other secrets live here.

-- One row per agent. user_id is UNIQUE because each person has one agent (plan decision D2).
-- state: creating = name claimed, body not set up yet; active = in use; off = switched off for good.
-- A name stays taken after its agent is off, so a revoked agent's name can never be reused by someone else.
CREATE TABLE agents (
  name TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('creating', 'active', 'off')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Who may create an agent while INVITE_ONLY is on (plan section 7: an invite list until mainnet).
CREATE TABLE invites (
  user_id TEXT PRIMARY KEY,
  added_at TEXT NOT NULL,
  note TEXT
);
