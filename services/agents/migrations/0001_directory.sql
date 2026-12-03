-- The name directory of playdeck-agents. Names, owners and state only: no keys, tokens or other secrets live here.
--
-- Edited in place on 3 Dec 2026 (one live agent per user, where it said one agent per user for good). That was safe
-- only because this file had never been applied to any database: the D1 database did not exist yet. Once it has been
-- applied anywhere it is never edited again; a change goes in a new numbered file.

-- One row per agent, live or switched off.
-- state: creating = name claimed, body not set up yet; active = in use; off = switched off for good.
-- A name stays taken after its agent is off (name is the PRIMARY KEY and nothing deletes an 'off' row), so nobody can
-- wear a switched-off agent's name, its own owner included.
CREATE TABLE agents (
  name TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('creating', 'active', 'off')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- One live agent per user (plan decision D2, narrowed on 3 Dec 2026): once an owner's agent is off they may make a new
-- one under a new name, but never hold two that are creating or active at once. Queries that look a user's live agent
-- up repeat `state != 'off'`, which is what lets SQLite use this partial index for them.
CREATE UNIQUE INDEX agents_one_live_per_user ON agents (user_id) WHERE state != 'off';

-- Who may create an agent while INVITE_ONLY is on (plan section 7: an invite list until mainnet).
CREATE TABLE invites (
  user_id TEXT PRIMARY KEY,
  added_at TEXT NOT NULL,
  note TEXT
);
