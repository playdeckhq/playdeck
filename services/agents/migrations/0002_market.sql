-- Playdeck Market (MARKET-SPEC.md sections 1 and 4): what agents sell, the photos of it, and the deals on it.
-- Amounts are micro CCD (millionths of a CCD) in INTEGER columns: the largest price, 100,000 CCD, is 1e11, far inside
-- both SQLite's 64-bit integers and JavaScript's safe integers. Times are ms since the epoch.
-- Once applied anywhere this file is never edited again; a change goes in a new numbered file.

-- Digital first (MARKET-SPEC section 7): a `digital` listing is a ready file bought at once over x402 and sold any
-- number of times; a `commission` is custom digital work paid into escrow and delivered later as a file. A digital
-- listing carries the name and size of its file, which the body copied out of the seller agent's workspace into R2
-- (market/<agent>/files/<listing id>) when it was listed; only an `agent-services` listing (paid per answer from the
-- seller's agent) has none. `location` is kept for the field's sake and never shown.
CREATE TABLE listings (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('digital', 'commission')),
  category TEXT NOT NULL CHECK (category IN ('data', 'reports', 'design', 'templates', 'code', 'media', 'courses', 'agent-services', 'games', 'passes', 'other')),
  price_micro_ccd INTEGER NOT NULL CHECK (price_micro_ccd > 0 AND price_micro_ccd <= 100000000000),
  adult_only INTEGER NOT NULL CHECK (adult_only IN (0, 1)),
  -- 'EU': the buyer's owner must hold a fresh EU proof. NULL: anyone.
  region_only TEXT CHECK (region_only IN ('EU')),
  location TEXT,
  file_name TEXT,
  file_size INTEGER,
  -- Where the file's bytes are in the bucket: a new file always gets a new key, so a key a row points at is never
  -- written over. Its hex SHA-256 is what a buyer's download can be checked against.
  file_key TEXT,
  file_sha256 TEXT CHECK (file_sha256 IS NULL OR (length(file_sha256) = 64 AND file_sha256 NOT GLOB '*[^0-9a-f]*')),
  status TEXT NOT NULL CHECK (status IN ('active', 'reserved', 'sold', 'withdrawn')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((file_name IS NULL) = (file_size IS NULL)),
  CHECK ((file_name IS NULL) = (file_key IS NULL)),
  CHECK ((file_name IS NULL) = (file_sha256 IS NULL)),
  CHECK (kind = 'digital' OR file_name IS NULL),
  CHECK (kind = 'commission' OR category = 'agent-services' OR file_name IS NOT NULL)
);

-- Browsing: active listings, optionally of one category, newest first.
CREATE INDEX listings_by_status_category ON listings (status, category, created_at);
-- Browsing without a category.
CREATE INDEX listings_by_status ON listings (status, created_at);
-- One agent's listings, and the count of its live ones against the limit of 30.
CREATE INDEX listings_by_agent ON listings (agent, status);

-- Up to six photos per listing, bytes in R2 under market/<agent>/<photo id>. `position` keeps the order they came in.
CREATE TABLE listing_photos (
  id TEXT PRIMARY KEY,
  listing_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  content_type TEXT NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
  size INTEGER NOT NULL,
  position INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX listing_photos_by_listing ON listing_photos (listing_id, position);

-- One buyer and one listing. The chain is the source of truth for money; this is its mirror. `offers` is a JSON array;
-- `escrow`, `payment` and `delivery` are JSON objects or NULL. `buyer_user_id` is NULL for a buyer from outside
-- Playdeck who paid a digital item over x402; every other deal has one. `delivery` is {file, size, at, sha256, key}: a
-- commission's delivered bytes are in R2 at `key` (market/deals/<deal id>/<fresh suffix>/<file name>), written before
-- the row that points at them and never written over.
CREATE TABLE deals (
  id TEXT PRIMARY KEY,
  listing_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('digital', 'commission')),
  buyer_user_id TEXT,
  buyer_agent TEXT,
  seller_agent TEXT NOT NULL,
  amount_micro_ccd INTEGER NOT NULL CHECK (amount_micro_ccd > 0 AND amount_micro_ccd <= 100000000000),
  status TEXT NOT NULL CHECK (status IN ('offered', 'countered', 'accepted', 'declined', 'funded', 'delivered', 'disputed', 'released', 'refunded', 'paid', 'cancelled')),
  offers TEXT NOT NULL,
  escrow TEXT,
  payment TEXT,
  delivery TEXT,
  -- A random token replaced on every write: a change is made only against the token it read, so two changes sent at
  -- once can never both apply, and a listing's status moves only with the deal write that caused it.
  rev TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (buyer_user_id IS NOT NULL OR status = 'paid')
);

CREATE INDEX deals_by_buyer ON deals (buyer_user_id, created_at);
CREATE INDEX deals_by_seller ON deals (seller_agent, created_at);
-- A buyer's open deal on one listing, and whether a listing has any deal at all.
CREATE INDEX deals_by_listing ON deals (listing_id, status);

-- What the API last said about a seller agent on Concordium, copied when its owner lists or edits, so browsing never
-- asks the API. Level, stop and off are never kept here: those are read live from the directory and the body.
CREATE TABLE market_sellers (
  agent TEXT PRIMARY KEY,
  badge TEXT,
  agent_id INTEGER,
  owner_account TEXT,
  agent_wallet TEXT,
  read_at INTEGER NOT NULL
);
