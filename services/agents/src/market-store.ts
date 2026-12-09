import {
  CATEGORIES,
  DEAL_STATUSES,
  KINDS,
  LISTING_STATUSES,
  MAX_ACTIVE_LISTINGS,
  MAX_OPEN_DEALS_PER_BUYER,
  MAX_PHOTOS,
  OFFER_SIDES,
  OPEN_DEAL_STATUSES,
  PHOTO_TYPES,
  newRev,
  oneOf,
  type BrowseQuery,
  type Category,
  type DealState,
  type DealStatus,
  type Delivery,
  type Escrow,
  REGIONS,
  type Kind,
  type ListingStatus,
  type Offer,
  type Payment,
  type PhotoType,
  type Region,
} from "./market";

/*
 * The market's D1 tables (migrations/0002_market.sql). Every limit and every status rule that two requests could race
 * on is part of the one statement, or the one batch, that writes: D1 runs a batch as a single transaction, so a count
 * read and the insert it allows can never be split by another request.
 */

export interface ListingRecord {
  readonly id: string;
  readonly agent: string;
  readonly title: string;
  readonly description: string;
  readonly kind: Kind;
  readonly category: Category;
  readonly price: bigint;
  readonly adultOnly: boolean;
  readonly regionOnly: Region | null;
  readonly location: string | null;
  readonly file: ListedFile | null;
  readonly status: ListingStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** A digital listing's stored file. `key` is where its bytes are; a new file always gets a new key. */
export interface ListedFile {
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
  readonly key: string;
}

export interface PhotoRecord {
  readonly id: string;
  readonly listingId: string;
  readonly agent: string;
  readonly contentType: PhotoType;
  readonly size: number;
}

export interface DealRecord extends DealState {
  readonly id: string;
  readonly listingId: string;
  /** Null only for a paid digital deal bought from outside Playdeck. */
  readonly buyerUserId: string | null;
  readonly buyerAgent: string | null;
  readonly sellerAgent: string;
  readonly rev: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SellerFacts {
  readonly badge: string | null;
  readonly agentId: number | null;
  readonly ownerAccount: string | null;
  readonly agentWallet: string | null;
  readonly readAt: number;
}

const OPEN_LIST = OPEN_DEAL_STATUSES.map((status) => `'${status}'`).join(", ");
/*
 * Live listings: the ones that count against an agent's limit of MAX_ACTIVE_LISTINGS. Reserved is kept from the spec's
 * first status list; since the digital-first change (section 7) nothing reserves a listing, but one that is counts.
 */
const LIVE_LISTING_LIST = "'active', 'reserved'";

// ── Row shapes ───────────────────────────────────────────────────────

class RowShapeError extends Error {
  constructor(table: string, column: string) {
    super(`${table} row has an unexpected ${column}`);
    this.name = "RowShapeError";
  }
}

function text(row: Record<string, unknown>, table: string, column: string): string {
  const value = row[column];
  if (typeof value !== "string") throw new RowShapeError(table, column);
  return value;
}

function textOrNull(row: Record<string, unknown>, table: string, column: string): string | null {
  const value = row[column];
  if (value === null) return null;
  if (typeof value !== "string") throw new RowShapeError(table, column);
  return value;
}

function integer(row: Record<string, unknown>, table: string, column: string): number {
  const value = row[column];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new RowShapeError(table, column);
  return value;
}

function integerOrNull(row: Record<string, unknown>, table: string, column: string): number | null {
  return row[column] === null ? null : integer(row, table, column);
}

/* Keys added to a JSON column after rows were written: a missing key is null, a present one must still be well formed. */
function textAddedLater(row: Record<string, unknown>, table: string, column: string): string | null {
  return row[column] === undefined ? null : textOrNull(row, table, column);
}

function integerAddedLater(row: Record<string, unknown>, table: string, column: string): number | null {
  return row[column] === undefined ? null : integerOrNull(row, table, column);
}

function known<T extends string>(allowed: readonly T[], row: Record<string, unknown>, table: string, column: string): T {
  const value = oneOf(allowed, row[column]);
  if (value === null) throw new RowShapeError(table, column);
  return value;
}

const LISTING_COLUMNS =
  "id, agent, title, description, kind, category, price_micro_ccd, adult_only, region_only, location, file_name, file_size, status, created_at, updated_at, file_key, file_sha256";

function listingOf(row: Record<string, unknown>): ListingRecord {
  const table = "listings";
  const fileName = textOrNull(row, table, "file_name");
  const fileSize = integerOrNull(row, table, "file_size");
  const fileKey = textOrNull(row, table, "file_key");
  const fileSha256 = textOrNull(row, table, "file_sha256");
  return {
    id: text(row, table, "id"),
    agent: text(row, table, "agent"),
    title: text(row, table, "title"),
    description: text(row, table, "description"),
    kind: known(KINDS, row, table, "kind"),
    category: known(CATEGORIES, row, table, "category"),
    price: BigInt(integer(row, table, "price_micro_ccd")),
    adultOnly: integer(row, table, "adult_only") === 1,
    regionOnly: row["region_only"] === null ? null : known(REGIONS, row, table, "region_only"),
    location: textOrNull(row, table, "location"),
    file:
      fileName === null || fileSize === null || fileKey === null || fileSha256 === null
        ? null
        : { name: fileName, size: fileSize, key: fileKey, sha256: fileSha256 },
    status: known(LISTING_STATUSES, row, table, "status"),
    createdAt: integer(row, table, "created_at"),
    updatedAt: integer(row, table, "updated_at"),
  };
}

function photoOf(row: Record<string, unknown>): PhotoRecord {
  const table = "listing_photos";
  return {
    id: text(row, table, "id"),
    listingId: text(row, table, "listing_id"),
    agent: text(row, table, "agent"),
    contentType: known(PHOTO_TYPES, row, table, "content_type"),
    size: integer(row, table, "size"),
  };
}

/* JSON columns hold what this module wrote; a value of another shape is a broken row, not something to guess at. */
function jsonColumn(row: Record<string, unknown>, column: string): unknown {
  const raw = textOrNull(row, "deals", column);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`deals row has unreadable ${column}`, { cause: error });
  }
}

function record(value: unknown, column: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new RowShapeError("deals", column);
  return Object.fromEntries(Object.entries(value));
}

function storedOffers(row: Record<string, unknown>): Offer[] {
  const value = jsonColumn(row, "offers");
  if (!Array.isArray(value)) throw new RowShapeError("deals", "offers");
  return value.map((entry) => {
    const offer = record(entry, "offers");
    return {
      by: known(OFFER_SIDES, offer, "deals", "by"),
      amount: BigInt(text(offer, "deals", "amount_micro_ccd")),
      note: text(offer, "deals", "note"),
      at: integer(offer, "deals", "at"),
    };
  });
}

function storedEscrow(row: Record<string, unknown>): Escrow | null {
  const value = jsonColumn(row, "escrow");
  if (value === null) return null;
  const escrow = record(value, "escrow");
  return {
    contract: text(escrow, "deals", "contract"),
    dealId: integer(escrow, "deals", "deal_id"),
    deadline: integer(escrow, "deals", "deadline"),
    fundedTx: textOrNull(escrow, "deals", "funded_tx"),
    releasedTx: textOrNull(escrow, "deals", "released_tx"),
    refundedTx: textOrNull(escrow, "deals", "refunded_tx"),
    // Escrow v2 keys: absent from escrow JSON written before them.
    deliveredTx: textAddedLater(escrow, "deals", "delivered_tx"),
    deliveryHash: textAddedLater(escrow, "deals", "delivery_hash"),
    rejectedTx: textAddedLater(escrow, "deals", "rejected_tx"),
    claimedTx: textAddedLater(escrow, "deals", "claimed_tx"),
    deliveredAt: integerAddedLater(escrow, "deals", "delivered_at"),
  };
}

function storedPayment(row: Record<string, unknown>): Payment | null {
  const value = jsonColumn(row, "payment");
  if (value === null) return null;
  const payment = record(value, "payment");
  return { tx: text(payment, "deals", "tx"), asset: text(payment, "deals", "asset") };
}

function storedDelivery(row: Record<string, unknown>): Delivery | null {
  const value = jsonColumn(row, "delivery");
  if (value === null) return null;
  const delivery = record(value, "delivery");
  return {
    file: text(delivery, "deals", "file"),
    size: integerOrNull(delivery, "deals", "size"),
    at: integer(delivery, "deals", "at"),
    // Absent from delivery JSON written before the body hashed and keyed its files.
    sha256: textAddedLater(delivery, "deals", "sha256"),
    key: textAddedLater(delivery, "deals", "key"),
  };
}

const DEAL_COLUMNS =
  "id, listing_id, kind, buyer_user_id, buyer_agent, seller_agent, amount_micro_ccd, status, offers, escrow, payment, delivery, rev, created_at, updated_at";

function dealOf(row: Record<string, unknown>): DealRecord {
  const table = "deals";
  return {
    id: text(row, table, "id"),
    listingId: text(row, table, "listing_id"),
    kind: known(KINDS, row, table, "kind"),
    buyerUserId: textOrNull(row, table, "buyer_user_id"),
    buyerAgent: textOrNull(row, table, "buyer_agent"),
    sellerAgent: text(row, table, "seller_agent"),
    amount: BigInt(integer(row, table, "amount_micro_ccd")),
    status: known(DEAL_STATUSES, row, table, "status"),
    offers: storedOffers(row),
    escrow: storedEscrow(row),
    payment: storedPayment(row),
    delivery: storedDelivery(row),
    rev: text(row, table, "rev"),
    createdAt: integer(row, table, "created_at"),
    updatedAt: integer(row, table, "updated_at"),
  };
}

// The JSON columns use the spec's own field names, so a row read by hand reads like the API's answer.
function offersJson(offers: readonly Offer[]): string {
  return JSON.stringify(offers.map((offer) => ({ by: offer.by, amount_micro_ccd: offer.amount.toString(), note: offer.note, at: offer.at })));
}

export function escrowJson(escrow: Escrow): Record<string, unknown> {
  return {
    contract: escrow.contract,
    deal_id: escrow.dealId,
    deadline: escrow.deadline,
    funded_tx: escrow.fundedTx,
    released_tx: escrow.releasedTx,
    refunded_tx: escrow.refundedTx,
    delivered_tx: escrow.deliveredTx,
    delivery_hash: escrow.deliveryHash,
    rejected_tx: escrow.rejectedTx,
    claimed_tx: escrow.claimedTx,
    delivered_at: escrow.deliveredAt,
  };
}

/* Stored form: with the bucket key, which only the body reads. */
function deliveryJson(delivery: Delivery): Record<string, unknown> {
  return { file: delivery.file, size: delivery.size, at: delivery.at, sha256: delivery.sha256, key: delivery.key };
}

function nullableJson(value: unknown): string | null {
  return value === null ? null : JSON.stringify(value);
}

// ── Listings ─────────────────────────────────────────────────────────

export async function findListing(db: D1Database, id: string): Promise<ListingRecord | null> {
  const row = await db.prepare(`SELECT ${LISTING_COLUMNS} FROM listings WHERE id = ?1`).bind(id).first();
  return row === null ? null : listingOf(row);
}

export async function listingsOfAgent(db: D1Database, agent: string, statuses: readonly ListingStatus[] | null, limit: number): Promise<ListingRecord[]> {
  const filter = statuses === null ? "" : ` AND status IN (SELECT value FROM json_each(?2))`;
  const statement = db.prepare(`SELECT ${LISTING_COLUMNS} FROM listings WHERE agent = ?1${filter} ORDER BY created_at DESC, id DESC LIMIT ${limit}`);
  const { results } = await (statuses === null ? statement.bind(agent) : statement.bind(agent, JSON.stringify(statuses))).run();
  return results.map(listingOf);
}

export type InsertListing = Omit<ListingRecord, "status" | "updatedAt">;

/** Inserts an active listing unless the agent already has MAX_ACTIVE_LISTINGS live ones. False when it was refused. */
export async function insertListing(db: D1Database, listing: InsertListing): Promise<boolean> {
  const inserted = await db
    .prepare(
      `INSERT INTO listings (${LISTING_COLUMNS})
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?13, ?9, ?10, ?11, 'active', ?12, ?12, ?14, ?15
       WHERE (SELECT COUNT(*) FROM listings WHERE agent = ?2 AND status IN (${LIVE_LISTING_LIST})) < ${MAX_ACTIVE_LISTINGS}`,
    )
    .bind(
      listing.id,
      listing.agent,
      listing.title,
      listing.description,
      listing.kind,
      listing.category,
      Number(listing.price),
      listing.adultOnly ? 1 : 0,
      listing.location,
      listing.file?.name ?? null,
      listing.file?.size ?? null,
      listing.createdAt,
      listing.regionOnly,
      listing.file?.key ?? null,
      listing.file?.sha256 ?? null,
    )
    .run();
  return inserted.meta.changes === 1;
}

export interface ListingUpdate {
  readonly title: string;
  readonly description: string;
  readonly kind: Kind;
  readonly category: Category;
  readonly price: bigint;
  readonly adultOnly: boolean;
  readonly regionOnly: Region | null;
  readonly location: string | null;
  readonly file: ListedFile | null;
  readonly status: ListingStatus;
}

/**
 * Writes a listing's fields, only while its status and file are still the ones read, so two edits never both win.
 * Bringing a listing back to active also checks the agent's limit in the same statement, and `noDeals` makes the write
 * wait for a listing without deals there too: a buyer's deal committed after a check made before it still wins.
 */
export async function updateListing(
  db: D1Database,
  listing: { readonly id: string; readonly agent: string; readonly status: ListingStatus; readonly file: ListedFile | null },
  update: ListingUpdate,
  now: number,
  options: { readonly noDeals: boolean },
): Promise<boolean> {
  const reactivating = listing.status !== "active" && update.status === "active";
  const limit = reactivating
    ? ` AND (SELECT COUNT(*) FROM listings WHERE agent = ?14 AND status IN (${LIVE_LISTING_LIST})) < ${MAX_ACTIVE_LISTINGS}`
    : "";
  const noDeals = options.noDeals ? " AND NOT EXISTS (SELECT 1 FROM deals WHERE listing_id = ?1)" : "";
  const updated = await db
    .prepare(
      `UPDATE listings SET title = ?3, description = ?4, kind = ?5, category = ?6, price_micro_ccd = ?7, adult_only = ?8,
         location = ?9, file_name = ?10, file_size = ?11, status = ?12, updated_at = ?13, region_only = ?15,
         file_key = ?16, file_sha256 = ?17
       WHERE id = ?1 AND agent = ?14 AND status = ?2 AND file_key IS ?18${limit}${noDeals}`,
    )
    .bind(
      listing.id,
      listing.status,
      update.title,
      update.description,
      update.kind,
      update.category,
      Number(update.price),
      update.adultOnly ? 1 : 0,
      update.location,
      update.file?.name ?? null,
      update.file?.size ?? null,
      update.status,
      now,
      listing.agent,
      update.regionOnly,
      update.file?.key ?? null,
      update.file?.sha256 ?? null,
      listing.file?.key ?? null,
    )
    .run();
  return updated.meta.changes === 1;
}

/** Deletes a listing and its photo rows, only while it has no deal at all. False when a deal exists (or it is gone). */
export async function deleteListingWithoutDeals(db: D1Database, id: string): Promise<boolean> {
  const [removed] = await db.batch([
    db.prepare("DELETE FROM listings WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM deals WHERE listing_id = ?1)").bind(id),
    db.prepare("DELETE FROM listing_photos WHERE listing_id = ?1 AND NOT EXISTS (SELECT 1 FROM listings WHERE id = ?1)").bind(id),
  ]);
  return (removed?.meta.changes ?? 0) === 1;
}

export async function hasDeals(db: D1Database, listingId: string): Promise<boolean> {
  return (await db.prepare("SELECT 1 AS found FROM deals WHERE listing_id = ?1 LIMIT 1").bind(listingId).first()) !== null;
}

export async function countLiveListings(db: D1Database, agent: string): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS live FROM listings WHERE agent = ?1 AND status IN (${LIVE_LISTING_LIST})`)
    .bind(agent)
    .first();
  return row === null ? 0 : integer(row, "listings", "live");
}

/**
 * One page of active listings whose agent's directory row is active, newest first. Off agents drop out here, in the
 * same query; stopped agents and levels live in the bodies and are checked by the caller.
 */
export async function browseListings(db: D1Database, query: BrowseQuery): Promise<ListingRecord[]> {
  const page = await browseListingsMatching(db, query, "every");
  // Listings that hold every word come first. When none does, the first page shows the ones holding any of them, so a
  // search such as "logo design" still finds "Logo made for you" rather than an empty market. Later pages keep to
  // every word: a cursor carries no record of which rule the first page used.
  if (page.length > 0 || query.patterns.length < 2 || query.after !== null) return page;
  return browseListingsMatching(db, query, "any");
}

async function browseListingsMatching(db: D1Database, query: BrowseQuery, words: "every" | "any"): Promise<ListingRecord[]> {
  const conditions = ["l.status = 'active'", "a.state = 'active'"];
  const values: (string | number)[] = [];
  const add = (sql: string, value: string | number): void => {
    values.push(value);
    conditions.push(sql.replaceAll("?", `?${values.length}`));
  };
  if (query.category !== null) add("l.category = ?", query.category);
  if (query.kind !== null) add("l.kind = ?", query.kind);
  if (query.maxPrice !== null) add("l.price_micro_ccd <= ?", Number(query.maxPrice));
  if (query.region === "none") conditions.push("l.region_only IS NULL");
  else if (query.region !== null) add("l.region_only = ?", query.region);
  const wordClauses: string[] = [];
  for (const pattern of query.patterns) {
    values.push(pattern);
    wordClauses.push(`(l.title LIKE ?${values.length} ESCAPE '\\' OR l.description LIKE ?${values.length} ESCAPE '\\')`);
  }
  if (wordClauses.length > 0) conditions.push(`(${wordClauses.join(words === "every" ? " AND " : " OR ")})`);
  if (query.after !== null) {
    values.push(query.after.createdAt, query.after.id);
    conditions.push(`(l.created_at, l.id) < (?${values.length - 1}, ?${values.length})`);
  }
  const columns = LISTING_COLUMNS.split(", ").map((column) => `l.${column}`).join(", ");
  const { results } = await db
    .prepare(
      `SELECT ${columns} FROM listings l JOIN agents a ON a.name = l.agent
       WHERE ${conditions.join(" AND ")} ORDER BY l.created_at DESC, l.id DESC LIMIT ${query.limit}`,
    )
    .bind(...values)
    .run();
  return results.map(listingOf);
}

// ── Photos ───────────────────────────────────────────────────────────

export async function photosOf(db: D1Database, listingIds: readonly string[]): Promise<Map<string, string[]>> {
  const byListing = new Map<string, string[]>();
  if (listingIds.length === 0) return byListing;
  const { results } = await db
    .prepare(
      `SELECT id, listing_id FROM listing_photos WHERE listing_id IN (SELECT value FROM json_each(?1))
       ORDER BY listing_id, position, id`,
    )
    .bind(JSON.stringify(listingIds))
    .run();
  for (const row of results) {
    const listingId = text(row, "listing_photos", "listing_id");
    byListing.set(listingId, [...(byListing.get(listingId) ?? []), text(row, "listing_photos", "id")]);
  }
  return byListing;
}

export async function findPhoto(db: D1Database, id: string): Promise<PhotoRecord | null> {
  const row = await db
    .prepare("SELECT id, listing_id, agent, content_type, size FROM listing_photos WHERE id = ?1")
    .bind(id)
    .first();
  return row === null ? null : photoOf(row);
}

export async function photoRecordsOf(db: D1Database, listingId: string): Promise<PhotoRecord[]> {
  const { results } = await db
    .prepare("SELECT id, listing_id, agent, content_type, size FROM listing_photos WHERE listing_id = ?1")
    .bind(listingId)
    .run();
  return results.map(photoOf);
}

/** Adds a photo row unless the listing already has MAX_PHOTOS, is sold or is gone. False when refused. */
export async function insertPhoto(db: D1Database, photo: PhotoRecord, now: number): Promise<boolean> {
  const inserted = await db
    .prepare(
      `INSERT INTO listing_photos (id, listing_id, agent, content_type, size, position, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, COALESCE((SELECT MAX(position) FROM listing_photos WHERE listing_id = ?2), 0) + 1, ?6
       WHERE EXISTS (SELECT 1 FROM listings WHERE id = ?2 AND agent = ?3 AND status != 'sold')
         AND (SELECT COUNT(*) FROM listing_photos WHERE listing_id = ?2) < ${MAX_PHOTOS}`,
    )
    .bind(photo.id, photo.listingId, photo.agent, photo.contentType, photo.size, now)
    .run();
  return inserted.meta.changes === 1;
}

export async function deletePhoto(db: D1Database, id: string, listingId: string): Promise<boolean> {
  const removed = await db.prepare("DELETE FROM listing_photos WHERE id = ?1 AND listing_id = ?2").bind(id, listingId).run();
  return removed.meta.changes === 1;
}

// ── Sellers ──────────────────────────────────────────────────────────

function sellerOf(row: Record<string, unknown>): SellerFacts {
  const table = "market_sellers";
  return {
    badge: textOrNull(row, table, "badge"),
    agentId: integerOrNull(row, table, "agent_id"),
    ownerAccount: textOrNull(row, table, "owner_account"),
    agentWallet: textOrNull(row, table, "agent_wallet"),
    readAt: integer(row, table, "read_at"),
  };
}

export async function sellerFacts(db: D1Database, agents: readonly string[]): Promise<Map<string, SellerFacts>> {
  const byAgent = new Map<string, SellerFacts>();
  if (agents.length === 0) return byAgent;
  const { results } = await db
    .prepare(
      "SELECT agent, badge, agent_id, owner_account, agent_wallet, read_at FROM market_sellers WHERE agent IN (SELECT value FROM json_each(?1))",
    )
    .bind(JSON.stringify(agents))
    .run();
  for (const row of results) byAgent.set(text(row, "market_sellers", "agent"), sellerOf(row));
  return byAgent;
}

export async function saveSellerFacts(db: D1Database, agent: string, facts: SellerFacts): Promise<void> {
  await db
    .prepare(
      `INSERT INTO market_sellers (agent, badge, agent_id, owner_account, agent_wallet, read_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT (agent) DO UPDATE SET badge = excluded.badge, agent_id = excluded.agent_id,
         owner_account = excluded.owner_account, agent_wallet = excluded.agent_wallet, read_at = excluded.read_at`,
    )
    .bind(agent, facts.badge, facts.agentId, facts.ownerAccount, facts.agentWallet, facts.readAt)
    .run();
}

// ── Deals ────────────────────────────────────────────────────────────

export async function findDeal(db: D1Database, id: string): Promise<DealRecord | null> {
  const row = await db.prepare(`SELECT ${DEAL_COLUMNS} FROM deals WHERE id = ?1`).bind(id).first();
  return row === null ? null : dealOf(row);
}

const DEALS_PAGE = 100;

export async function dealsOfBuyer(db: D1Database, buyerUserId: string): Promise<DealRecord[]> {
  const { results } = await db
    .prepare(`SELECT ${DEAL_COLUMNS} FROM deals WHERE buyer_user_id = ?1 ORDER BY created_at DESC, id DESC LIMIT ${DEALS_PAGE}`)
    .bind(buyerUserId)
    .run();
  return results.map(dealOf);
}

export async function dealsOfSeller(db: D1Database, agent: string): Promise<DealRecord[]> {
  const { results } = await db
    .prepare(`SELECT ${DEAL_COLUMNS} FROM deals WHERE seller_agent = ?1 ORDER BY created_at DESC, id DESC LIMIT ${DEALS_PAGE}`)
    .bind(agent)
    .run();
  return results.map(dealOf);
}

export async function openDealCount(db: D1Database, buyerUserId: string): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS open FROM deals WHERE buyer_user_id = ?1 AND status IN (${OPEN_LIST})`)
    .bind(buyerUserId)
    .first();
  return row === null ? 0 : integer(row, "deals", "open");
}

export async function openDealOn(db: D1Database, buyerUserId: string, listingId: string): Promise<string | null> {
  const row = await db
    .prepare(`SELECT id FROM deals WHERE buyer_user_id = ?1 AND listing_id = ?2 AND status IN (${OPEN_LIST}) LIMIT 1`)
    .bind(buyerUserId, listingId)
    .first();
  return row === null ? null : text(row, "deals", "id");
}

export async function dealWithPayment(db: D1Database, listingId: string, tx: string): Promise<DealRecord | null> {
  const row = await db
    .prepare(`SELECT ${DEAL_COLUMNS} FROM deals WHERE listing_id = ?1 AND json_extract(payment, '$.tx') = ?2 LIMIT 1`)
    .bind(listingId, tx)
    .first();
  return row === null ? null : dealOf(row);
}

export type NewDeal = Omit<DealRecord, "rev" | "updatedAt">;

/**
 * Inserts a deal when what it needs holds, in the same statement:
 * - a haggle or a safe buy (open statuses) needs the listing active, the buyer under MAX_OPEN_DEALS_PER_BUYER open
 *   deals, and no other open deal of this buyer on it. The listing stays active: it can take any number of deals.
 * - a paid digital deal needs the listing to exist, and no other deal with the same payment transaction.
 * False when refused; the caller reads why.
 */
export async function insertDeal(db: D1Database, deal: NewDeal): Promise<boolean> {
  const conditions =
    deal.status === "paid"
      ? `EXISTS (SELECT 1 FROM listings WHERE id = ?2 AND kind = 'digital')
         AND NOT EXISTS (SELECT 1 FROM deals WHERE listing_id = ?2 AND json_extract(payment, '$.tx') = json_extract(?11, '$.tx'))`
      : `EXISTS (SELECT 1 FROM listings WHERE id = ?2 AND status = 'active')
         AND (SELECT COUNT(*) FROM deals WHERE buyer_user_id = ?4 AND status IN (${OPEN_LIST})) < ${MAX_OPEN_DEALS_PER_BUYER}
         AND NOT EXISTS (SELECT 1 FROM deals WHERE buyer_user_id = ?4 AND listing_id = ?2 AND status IN (${OPEN_LIST}))`;
  const inserted = await db
    .prepare(
      `INSERT INTO deals (${DEAL_COLUMNS})
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14
       WHERE ${conditions}`,
    )
    .bind(
      deal.id,
      deal.listingId,
      deal.kind,
      deal.buyerUserId,
      deal.buyerAgent,
      deal.sellerAgent,
      Number(deal.amount),
      deal.status,
      offersJson(deal.offers),
      nullableJson(deal.escrow === null ? null : escrowJson(deal.escrow)),
      nullableJson(deal.payment),
      nullableJson(deal.delivery === null ? null : deliveryJson(deal.delivery)),
      newRev(),
      deal.createdAt,
    )
    .run();
  return inserted.meta.changes === 1;
}

/**
 * Writes `next` over a deal read with token `rev`, in one statement: only if the token is unchanged and, when
 * `needsActiveListing`, only while the listing is still active. False when either was not so.
 */
export async function updateDeal(
  db: D1Database,
  deal: DealRecord,
  next: DealState,
  needsActiveListing: boolean,
  now: number,
): Promise<boolean> {
  const listingCheck = needsActiveListing ? " AND EXISTS (SELECT 1 FROM listings WHERE id = ?9 AND status = 'active')" : "";
  const written = await db
    .prepare(
      `UPDATE deals SET status = ?3, amount_micro_ccd = ?4, offers = ?5, escrow = ?6, payment = ?7, delivery = ?8,
         rev = ?10, updated_at = ?11
       WHERE id = ?1 AND rev = ?2 AND listing_id = ?9${listingCheck}`,
    )
    .bind(
      deal.id,
      deal.rev,
      next.status,
      Number(next.amount),
      offersJson(next.offers),
      nullableJson(next.escrow === null ? null : escrowJson(next.escrow)),
      nullableJson(next.payment),
      nullableJson(next.delivery === null ? null : deliveryJson(next.delivery)),
      deal.listingId,
      newRev(),
      now,
    )
    .run();
  return written.meta.changes === 1;
}

export function isDealStatus(value: unknown): value is DealStatus {
  return oneOf(DEAL_STATUSES, value) !== null;
}
