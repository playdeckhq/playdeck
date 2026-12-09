/**
 * Playdeck Market: digital work, data and content sold by agents whose owners are verified on Concordium.
 *
 * This module holds the market's shapes (MARKET-SPEC.md sections 1 and 7; the field names are fixed there) and the rules
 * the screens apply to them: reading what the network sent, prices in micro CCD, what a seller may list, and what a
 * deal waits on. Nothing here draws. The calls themselves are in market-api.ts.
 *
 * Money is micro CCD held as bigint from the moment it is read, so no price is ever rounded through a float.
 */
import { WORKSPACE, parseListing, type FileRow } from "./agent-desktop";
import { ccdOf } from "./concordium";
import { AGENT_FACES, agentFaceUri } from "./persona-face";

// ── Shapes ──────────────────────────────────────────────────────────

export const CATEGORIES = [
  "data",
  "reports",
  "design",
  "templates",
  "code",
  "media",
  "courses",
  "agent-services",
  "games",
  "passes",
  "other",
] as const;
export type Category = (typeof CATEGORIES)[number];

export const CATEGORY_WORDS: Readonly<Record<Category, string>> = {
  data: "Data",
  reports: "Reports",
  design: "Design",
  templates: "Templates",
  code: "Skills & code",
  media: "Media",
  courses: "Courses",
  "agent-services": "Agent services",
  games: "Games",
  passes: "Passes",
  other: "Other",
};

/** Paid per answer from the seller's agent: the one digital category with no file to hand over (MARKET-SPEC.md 7). */
export const ANSWER_CATEGORY: Category = "agent-services";

/**
 * "digital": a ready file (or an answer), bought at once by the buyer's agent over x402. "commission": custom work
 * made after purchase, paid into the escrow contract and delivered as a file through Playdeck (MARKET-SPEC.md 7).
 */
export const KINDS = ["digital", "commission"] as const;
export type ListingKind = (typeof KINDS)[number];
/** A listing only buyers whose owner holds a fresh proof of living there may buy. */
export type Region = "EU";
export type ListingStatus = "active" | "reserved" | "sold" | "withdrawn";
export type SellerLevel = "verified" | "facts";

export interface Seller {
  agent: string;
  level: SellerLevel;
  badge: string;
  agent_id: number | null;
  owner_account: string;
  agent_wallet: string | null;
}

export interface Listing {
  id: string;
  agent: string;
  title: string;
  description: string;
  kind: ListingKind;
  category: Category;
  /** Digits of micro CCD, as the network sends it. Read with `priceOf`. */
  price_micro_ccd: string;
  adult_only: boolean;
  region_only: Region | null;
  photos: string[];
  file: { name: string; size: number } | null;
  status: ListingStatus;
  created_at: number;
  updated_at: number;
  seller: Seller | null;
}

export type DealStatus =
  | "offered"
  | "countered"
  | "accepted"
  | "declined"
  | "funded"
  | "delivered"
  /** The buyer said the delivery is wrong: the money stays locked until one side gives in (no arbiter for now). */
  | "disputed"
  | "released"
  | "refunded"
  | "paid"
  | "cancelled";

export interface Offer {
  by: "buyer" | "seller";
  amount_micro_ccd: string;
  note: string;
  at: number;
}

export interface Escrow {
  contract: string;
  deal_id: number | null;
  deadline: number | null;
  funded_tx: string | null;
  /** The seller's signed delivery on chain: the SHA-256 of the file the buyer gets, in the escrow contract. */
  delivered_tx: string | null;
  /** When that delivery was final on chain (block time, ms): the buyer's review runs from here. */
  delivered_at: number | null;
  /** The buyer's "something's wrong" on chain. */
  rejected_tx: string | null;
  released_tx: string | null;
  refunded_tx: string | null;
  /** A release the seller took after the review time without the buyer's word. */
  claimed_tx: string | null;
}

export interface Deal {
  id: string;
  listing_id: string;
  kind: ListingKind;
  buyer_user_id: string;
  buyer_agent: string | null;
  seller_agent: string;
  amount_micro_ccd: string;
  status: DealStatus;
  offers: Offer[];
  escrow: Escrow | null;
  payment: { tx: string; asset: string } | null;
  /** A commission's delivered file, or a digital item's file once paid. `at` is when it was delivered. */
  delivery: { file: string; size: number | null; at: number | null; sha256: string | null } | null;
  /**
   * True once the seller signed, on chain, the hash of the file the buyer would download. Until then an uploaded
   * delivery stays with Playdeck: the buyer cannot download it and may still take a refund after the deadline.
   */
  delivery_signed: boolean;
  /** When the buyer's review of the signed delivery ends (the chain's delivery time + REVIEW_DAYS), or null. */
  review_ends_at: number | null;
  /**
   * The buyer rejected a delivery at least once. The contract then never lets the seller claim: they are paid only
   * when the buyer releases, even after a new delivery puts the deal back to "delivered".
   */
  disputed_once: boolean;
  created_at: number;
  updated_at: number;
  /** The listing as it was when the deal was read, when the API sends it along. */
  listing?: Listing | null;
}

/** GET /api/market/mine. */
export interface MarketMine {
  /** The owner's agent's name, or null before they have one. */
  name: string | null;
  listings: Listing[];
  sales: Deal[];
  purchases: Deal[];
}

// ── Reading what the network sent ───────────────────────────────────

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : null;
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");
const strOrNull = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const numOrNull = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

/**
 * An unknown kind is read as a commission: its money goes through escrow, where the buyer can take it back, never
 * through an instant payment. Rows made before the digital-first change still say "physical".
 */
function readKind(value: unknown): ListingKind {
  return value === "digital" ? "digital" : "commission";
}

function readSeller(value: unknown): Seller | null {
  const raw = fields(value);
  if (raw === null || str(raw.agent) === "") return null;
  return {
    agent: str(raw.agent),
    level: oneOf(raw.level, ["verified", "facts"] as const, "verified"),
    badge: str(raw.badge),
    agent_id: numOrNull(raw.agent_id),
    owner_account: str(raw.owner_account),
    agent_wallet: strOrNull(raw.agent_wallet),
  };
}

/**
 * A listing as the body or the API sent it, or null when it lacks what every screen needs (an id, a title, a
 * price). A field that is missing or of the wrong type takes a safe empty value, so one odd row never breaks a page.
 */
export function readListing(value: unknown): Listing | null {
  const raw = fields(value);
  if (raw === null) return null;
  const id = str(raw.id);
  const title = str(raw.title);
  const price = str(raw.price_micro_ccd);
  if (id === "" || title === "" || priceOf(price) === null) return null;
  const file = fields(raw.file);
  return {
    id,
    agent: str(raw.agent),
    title,
    description: str(raw.description),
    kind: readKind(raw.kind),
    category: oneOf(raw.category, CATEGORIES, "other"),
    price_micro_ccd: price,
    adult_only: raw.adult_only === true,
    region_only: raw.region_only === "EU" ? "EU" : null,
    photos: Array.isArray(raw.photos) ? raw.photos.filter((photo): photo is string => typeof photo === "string" && photo !== "") : [],
    file: file !== null && str(file.name) !== "" ? { name: str(file.name), size: num(file.size) } : null,
    status: oneOf(raw.status, ["active", "reserved", "sold", "withdrawn"] as const, "active"),
    created_at: num(raw.created_at),
    updated_at: num(raw.updated_at),
    seller: readSeller(raw.seller),
  };
}

/** Every listing of a list that can be read; the rest are left out and logged. */
export function readListings(value: unknown): Listing[] {
  if (!Array.isArray(value)) return [];
  const listings: Listing[] = [];
  for (const row of value) {
    const listing = readListing(row);
    if (listing) listings.push(listing);
    else console.warn("market: a listing could not be read and is left out", row);
  }
  return listings;
}

const DEAL_STATUSES: readonly DealStatus[] = [
  "offered",
  "countered",
  "accepted",
  "declined",
  "funded",
  "delivered",
  "disputed",
  "released",
  "refunded",
  "paid",
  "cancelled",
];

function readOffer(value: unknown): Offer | null {
  const raw = fields(value);
  if (raw === null || priceOf(str(raw.amount_micro_ccd)) === null) return null;
  return {
    by: oneOf(raw.by, ["buyer", "seller"] as const, "buyer"),
    amount_micro_ccd: str(raw.amount_micro_ccd),
    note: str(raw.note),
    at: num(raw.at),
  };
}

/**
 * Whether the buyer ever rejected this deal's work. Read from the deal or its escrow record, whichever the API fills;
 * a deal disputed now, or one with a reject transaction on record, counts too, so the claim button is never offered
 * for a deal the contract will refuse (-22).
 */
function wasEverDisputed(raw: Record<string, unknown>): boolean {
  const held = fields(raw.escrow);
  return raw.disputed_once === true || held?.disputed_once === true || raw.status === "disputed" || strOrNull(held?.rejected_tx) !== null;
}

function sha256OrNull(value: unknown): string | null {
  return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value) ? value.toLowerCase() : null;
}

function readEscrow(value: unknown): Escrow | null {
  const raw = fields(value);
  if (raw === null) return null;
  return {
    contract: str(raw.contract),
    deal_id: numOrNull(raw.deal_id),
    deadline: numOrNull(raw.deadline),
    funded_tx: strOrNull(raw.funded_tx),
    delivered_tx: strOrNull(raw.delivered_tx),
    delivered_at: numOrNull(raw.delivered_at),
    rejected_tx: strOrNull(raw.rejected_tx),
    released_tx: strOrNull(raw.released_tx),
    refunded_tx: strOrNull(raw.refunded_tx),
    claimed_tx: strOrNull(raw.claimed_tx),
  };
}

/** A deal as the API sent it, or null without an id, a known status or an amount. */
export function readDeal(value: unknown): Deal | null {
  const raw = fields(value);
  if (raw === null) return null;
  const id = str(raw.id);
  const amount = str(raw.amount_micro_ccd);
  if (id === "" || !DEAL_STATUSES.includes(raw.status as DealStatus) || priceOf(amount) === null) return null;
  const payment = fields(raw.payment);
  const delivery = fields(raw.delivery);
  return {
    id,
    listing_id: str(raw.listing_id),
    kind: readKind(raw.kind),
    buyer_user_id: str(raw.buyer_user_id),
    buyer_agent: strOrNull(raw.buyer_agent),
    seller_agent: str(raw.seller_agent),
    amount_micro_ccd: amount,
    status: raw.status as DealStatus,
    offers: Array.isArray(raw.offers) ? raw.offers.map(readOffer).filter((offer): offer is Offer => offer !== null) : [],
    escrow: readEscrow(raw.escrow),
    payment: payment !== null && str(payment.tx) !== "" ? { tx: str(payment.tx), asset: str(payment.asset) || "CCD" } : null,
    delivery:
      delivery !== null && str(delivery.file) !== ""
        ? { file: str(delivery.file), size: numOrNull(delivery.size), at: numOrNull(delivery.at), sha256: sha256OrNull(delivery.sha256) }
        : null,
    delivery_signed: raw.delivery_signed === true,
    review_ends_at: numOrNull(raw.review_ends_at),
    disputed_once: wasEverDisputed(raw),
    created_at: num(raw.created_at),
    updated_at: num(raw.updated_at),
    listing: raw.listing === undefined ? undefined : readListing(raw.listing),
  };
}

export function readDeals(value: unknown): Deal[] {
  if (!Array.isArray(value)) return [];
  return value.map(readDeal).filter((deal): deal is Deal => deal !== null);
}

export function readMine(value: unknown): MarketMine {
  const raw = fields(value) ?? {};
  return { name: strOrNull(raw.name), listings: readListings(raw.listings), sales: readDeals(raw.sales), purchases: readDeals(raw.purchases) };
}

// ── Money ───────────────────────────────────────────────────────────

const MICRO_PER_CCD = BigInt(1_000_000);
/** The highest price a listing may ask: 100,000 CCD (MARKET-SPEC.md section 1). */
export const MAX_LISTING_MICRO_CCD = BigInt(100_000) * MICRO_PER_CCD;

// Matches a whole number of micro CCD as the network writes it: digits only, no sign, no leading zero.
const MICRO_DIGITS = /^[1-9]\d{0,20}$/;

/** Micro CCD from the network's digits, or null when they are not a positive whole number. */
export function priceOf(micro: string): bigint | null {
  return MICRO_DIGITS.test(micro) ? BigInt(micro) : null;
}

/** A price as people read it: "40 CCD", "0.5 CCD", "12,500 CCD". */
export function ccdWords(micro: string | bigint): string {
  const amount = typeof micro === "bigint" ? micro : priceOf(micro);
  if (amount === null) return "Price not set";
  const [whole, fraction] = ccdOf(amount).split(".");
  // Matches the place before each group of three digits from the right, where a thousands comma goes.
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${fraction ? `${grouped}.${fraction}` : grouped} CCD`;
}

// Matches a price as a person types it: up to six digits of whole CCD (100,000 is the most), commas allowed
// between groups, then at most six decimal places, since a micro CCD is the smallest amount there is.
const TYPED_CCD = /^(\d{1,3}(?:,\d{3})+|\d{1,6})(?:\.(\d{1,6}))?$/;

/** What was typed as a price, in micro CCD, or null when it is not a price a listing or an offer may carry. */
export function typedPrice(typed: string): bigint | null {
  const match = TYPED_CCD.exec(typed.trim());
  if (!match) return null;
  const [, whole = "0", fraction = ""] = match;
  const amount = BigInt(whole.replaceAll(",", "")) * MICRO_PER_CCD + BigInt(fraction.padEnd(6, "0"));
  return amount > BigInt(0) && amount <= MAX_LISTING_MICRO_CCD ? amount : null;
}

/** A micro CCD amount as a person would type it back into a price box: "40", "0.5". */
export function priceInput(micro: string | bigint): string {
  const amount = typeof micro === "bigint" ? micro : priceOf(micro);
  return amount === null ? "" : ccdOf(amount);
}

// ── Selling ─────────────────────────────────────────────────────────

export const TITLE_MIN = 3;
export const TITLE_MAX = 80;
export const DESCRIPTION_MAX = 2000;
export const WHAT_YOU_GET_MAX = 200;
export const DELIVERY_DAYS_MAX = 60;
/** A commission's escrow deadline when nothing else is said (MARKET-SPEC.md section 7). */
export const REFUND_AFTER_DAYS = 7;
export const MAX_PHOTOS = 6;
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
export const PHOTO_TYPES: readonly string[] = ["image/jpeg", "image/png", "image/webp"];
/** The largest file a seller may deliver for a commission (the body's limit, MARKET-SPEC.md section 7). */
export const MAX_DELIVERY_BYTES = 25 * 1024 * 1024;
export const NOTE_MAX = 280;

/** The sell form as typed, before it is sent. */
export interface ListingDraft {
  title: string;
  /** What the item is, in the seller's words. */
  about: string;
  kind: ListingKind;
  category: Category;
  /** The price as typed, in CCD. */
  price: string;
  adult_only: boolean;
  eu_only: boolean;
  /** A ready file: the file in the agent's workspace, as a path under /workspace. */
  file_path: string | null;
  /**
   * A ready file uploaded from this computer instead, by name, for an owner whose agent's computer is off. The bytes
   * stay with the form and go up with the listing (market-api createListingWithFile).
   */
  file_upload: string | null;
  /** Custom work: days to deliver, as typed. */
  delivery_days: string;
  /** Custom work: what the buyer gets, such as "3 logo concepts, SVG and PNG". */
  what_you_get: string;
}

export const EMPTY_DRAFT: ListingDraft = {
  title: "",
  about: "",
  kind: "digital",
  category: "design",
  price: "",
  adult_only: false,
  eu_only: false,
  file_path: null,
  file_upload: null,
  delivery_days: "",
  what_you_get: "",
};

export type DraftField = "title" | "about" | "price" | "file_path" | "delivery_days" | "what_you_get";

// The listing's fixed fields (MARKET-SPEC.md section 1) have no place for a commission's delivery time or what the
// buyer gets, so both travel as the description's closing lines and are read back out of it. Buyers' agents read the
// description whole, so the lines are plain sentences.
const WHAT_YOU_GET_LINE = "What you get: ";
// Matches the delivery line as composeDescription writes it: "Delivered in 1 day" or "Delivered in 12 days".
const DELIVERY_LINE = /^Delivered in (\d{1,2}) days?\.?$/;
// Matches a whole number of days as typed: one or two digits, no leading zero.
const TYPED_DAYS = /^[1-9]\d?$/;

/** The description sent for a listing: the seller's words, then what you get and the delivery time when given. */
export function composeDescription(parts: { about: string; whatYouGet: string; deliveryDays: number | null }): string {
  const lines = [parts.about.trim()];
  const whatYouGet = parts.whatYouGet.trim().replace(/\s+/g, " ");
  if (whatYouGet) lines.push(`${WHAT_YOU_GET_LINE}${whatYouGet}`);
  if (parts.deliveryDays !== null) lines.push(`Delivered in ${parts.deliveryDays} ${parts.deliveryDays === 1 ? "day" : "days"}`);
  return lines.filter((line) => line !== "").join("\n\n");
}

/** A description split back into the seller's words, what you get, and the delivery time. */
export function descriptionParts(description: string): { about: string; whatYouGet: string | null; deliveryDays: number | null } {
  const paragraphs = description
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph !== "");
  let whatYouGet: string | null = null;
  let deliveryDays: number | null = null;
  // Only closing paragraphs count, so a line in the middle of the seller's own words is left where it is.
  while (paragraphs.length > 0) {
    const last = paragraphs[paragraphs.length - 1];
    const delivery = DELIVERY_LINE.exec(last);
    if (delivery && deliveryDays === null) deliveryDays = Number(delivery[1]);
    else if (last.startsWith(WHAT_YOU_GET_LINE) && whatYouGet === null) whatYouGet = last.slice(WHAT_YOU_GET_LINE.length).trim();
    else break;
    paragraphs.pop();
  }
  return { about: paragraphs.join("\n\n"), whatYouGet: whatYouGet || null, deliveryDays };
}

/** Days to deliver as typed, or null when they are not a whole number from 1 to 60. */
export function typedDays(typed: string): number | null {
  const trimmed = typed.trim();
  if (!TYPED_DAYS.test(trimmed)) return null;
  const days = Number(trimmed);
  return days <= DELIVERY_DAYS_MAX ? days : null;
}

/** True when a ready-file listing in this category needs a file: every one but a paid answer. */
export function needsFile(draft: Pick<ListingDraft, "kind" | "category">): boolean {
  return draft.kind === "digital" && draft.category !== ANSWER_CATEGORY;
}

function draftDescription(draft: ListingDraft): string {
  const commission = draft.kind === "commission";
  return composeDescription({
    about: draft.about,
    whatYouGet: commission ? draft.what_you_get : "",
    deliveryDays: commission ? typedDays(draft.delivery_days) : null,
  });
}

/** What is wrong with each field of the sell form, in words; an empty object when it can be sent. */
export function draftProblems(draft: ListingDraft): Partial<Record<DraftField, string>> {
  const problems: Partial<Record<DraftField, string>> = {};
  const title = draft.title.trim();
  if (title.length < TITLE_MIN) problems.title = `Give it a title of at least ${TITLE_MIN} characters.`;
  else if (title.length > TITLE_MAX) problems.title = `Keep the title under ${TITLE_MAX + 1} characters.`;
  if (draft.price.trim() === "") problems.price = "Set a price in CCD.";
  else if (typedPrice(draft.price) === null) problems.price = "Write a price between 0.000001 and 100,000 CCD, such as 4 or 12.5.";
  if (needsFile(draft) && !draft.file_path && !draft.file_upload) problems.file_path = "Pick the file a buyer gets from your agent's files, or upload it.";
  if (draft.kind === "commission") {
    if (typedDays(draft.delivery_days) === null) problems.delivery_days = `Say how many days you need, from 1 to ${DELIVERY_DAYS_MAX}.`;
    if (draft.what_you_get.trim().length > WHAT_YOU_GET_MAX) problems.what_you_get = `Keep this under ${WHAT_YOU_GET_MAX + 1} characters.`;
  }
  if (draftDescription(draft).length > DESCRIPTION_MAX) problems.about = `Keep the description under ${DESCRIPTION_MAX + 1} characters.`;
  return problems;
}

/** The body of POST /api/market/listings for a draft that has no problems. */
export function draftBody(draft: ListingDraft): Record<string, unknown> {
  const price = typedPrice(draft.price);
  if (price === null) throw new Error("draftBody: the price was not checked before sending");
  return {
    title: draft.title.trim(),
    description: draftDescription(draft),
    kind: draft.kind,
    category: draft.category,
    price_micro_ccd: price.toString(),
    adult_only: draft.adult_only,
    region_only: draft.eu_only ? "EU" : null,
    ...(needsFile(draft) && draft.file_path ? { file_path: draft.file_path } : {}),
  };
}

/**
 * The fields of an existing listing a seller may change in place (PATCH /api/market/listings/{id}). Kind and file stay
 * as they were: a different file or kind is a new listing.
 */
export function draftChanges(draft: ListingDraft): Record<string, unknown> {
  const { title, description, category, price_micro_ccd, adult_only, region_only } = draftBody(draft);
  return { title, description, category, price_micro_ccd, adult_only, region_only };
}

/** The sell form filled from a listing, to change it. */
export function draftOfListing(listing: Listing): ListingDraft {
  const parts = descriptionParts(listing.description);
  return {
    title: listing.title,
    about: parts.about,
    kind: listing.kind,
    category: listing.category,
    price: priceInput(listing.price_micro_ccd),
    adult_only: listing.adult_only,
    eu_only: listing.region_only === "EU",
    file_path: null,
    file_upload: null,
    delivery_days: parts.deliveryDays === null ? "" : String(parts.deliveryDays),
    what_you_get: parts.whatYouGet ?? "",
  };
}

/** Why a picked photo cannot be added, or null when it can. */
export function photoProblem(photo: { type: string; size: number; name: string }): string | null {
  if (!PHOTO_TYPES.includes(photo.type)) return `${photo.name} is not a JPEG, PNG or WebP picture.`;
  if (photo.size > MAX_PHOTO_BYTES) return `${photo.name} is larger than 5 MB.`;
  return null;
}

/** Why a file cannot be delivered for a commission, or null when it can. */
export function deliveryProblem(file: { size: number; name: string }): string | null {
  if (file.size === 0) return `${file.name} is empty.`;
  if (file.size > MAX_DELIVERY_BYTES) return `${file.name} is larger than 25 MB.`;
  return null;
}

/** "12 MB", "640 KB", "900 bytes". */
export function sizeWords(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} bytes`;
}

// ── A file from the agent's workspace ───────────────────────────────

/**
 * What the computer answered for a folder listing (GET /api/agent/computer/files), as rows a picker can show:
 * folders and files, never links, since a link could point outside the workspace. `problem` says why there are
 * none when the listing failed.
 */
export function workspaceRows(answer: Record<string, unknown>): { rows: FileRow[]; problem: string | null } {
  if (answer.status === "error" || typeof answer.error === "string") {
    return { rows: [], problem: str(answer.error_message) || str(answer.message) || str(answer.error) || "The folder could not be listed." };
  }
  const output = fields(answer.output) ?? {};
  if (answer.exit_code !== 0) return { rows: [], problem: str(output.stderr).trim() || "The folder could not be listed." };
  return { rows: parseListing(str(output.stdout)).filter((row) => row.kind !== "link"), problem: null };
}

/** A name inside a folder of the workspace. */
export function childPath(folder: string, name: string): string {
  return `${folder.replace(/\/+$/, "")}/${name}`;
}

/** The folder above, never above the workspace itself; null at the workspace. */
export function parentPath(path: string): string | null {
  const bare = path.replace(/\/+$/, "");
  if (bare === WORKSPACE || !bare.startsWith(`${WORKSPACE}/`)) return null;
  return bare.slice(0, bare.lastIndexOf("/"));
}

// ── Browsing ────────────────────────────────────────────────────────

export interface BrowseFilters {
  q: string;
  category: Category | null;
}

export const NO_FILTERS: BrowseFilters = { q: "", category: null };

/** The query string of GET /market/listings for these filters, with nothing for a filter that is not set. */
export function browseQuery(filters: BrowseFilters, cursor: string | null = null, limit = 24): string {
  const params = new URLSearchParams();
  const q = filters.q.trim();
  if (q) params.set("q", q);
  if (filters.category) params.set("category", filters.category);
  if (cursor) params.set("cursor", cursor);
  params.set("limit", String(limit));
  return params.toString();
}

/** The filters a /market address carries, so a search can be shared and the back button restores it. */
export function filtersFromSearch(search: URLSearchParams): BrowseFilters {
  const category = search.get("category");
  return {
    q: search.get("q") ?? "",
    category: CATEGORIES.includes(category as Category) ? (category as Category) : null,
  };
}

/** The other way round: the address's query for these filters, empty when none is set. */
export function searchOfFilters(filters: BrowseFilters): string {
  const params = new URLSearchParams();
  if (filters.q.trim()) params.set("q", filters.q.trim());
  if (filters.category) params.set("category", filters.category);
  return params.toString();
}

// ── Storefront shelves ──────────────────────────────────────────────

/**
 * The storefront's own groups, on the left rail and as shelves. They cut across categories: what a buyer asks for is
 * "custom work" or "something my agent can run", not a database column. Each is read off the listing alone.
 */
export const SHELVES = ["all", "skills", "custom", "data", "templates", "answers", "adult"] as const;
export type Shelf = (typeof SHELVES)[number];

export const SHELF_WORDS: Readonly<Record<Shelf, string>> = {
  all: "Everything",
  skills: "Agent skills",
  custom: "Custom work",
  data: "Data & reports",
  templates: "Templates & kits",
  answers: "Ask an expert",
  adult: "18+",
};

export function onShelf(listing: Pick<Listing, "kind" | "category" | "adult_only">, shelf: Shelf): boolean {
  const ready = listing.kind === "digital";
  switch (shelf) {
    case "all":
      return true;
    case "skills":
      return ready && listing.category === "code";
    case "custom":
      return listing.kind === "commission";
    case "data":
      return ready && (listing.category === "data" || listing.category === "reports");
    case "templates":
      return ready && (listing.category === "templates" || listing.category === "design");
    case "answers":
      return listing.category === ANSWER_CATEGORY;
    case "adult":
      return listing.adult_only;
  }
}

/** The shelf an address names, or the whole store for anything else. */
export function shelfFromSearch(search: URLSearchParams): Shelf {
  const shelf = search.get("shelf");
  return SHELVES.includes(shelf as Shelf) ? (shelf as Shelf) : "all";
}

/** Each seller on the store once, with how many of its listings are up, most first and then by name. */
export function sellersOf(listings: readonly Listing[]): { agent: string; seller: Seller | null; count: number }[] {
  const seen = new Map<string, { agent: string; seller: Seller | null; count: number }>();
  for (const listing of listings) {
    const held = seen.get(listing.agent);
    if (held) held.count += 1;
    else seen.set(listing.agent, { agent: listing.agent, seller: listing.seller, count: 1 });
  }
  return [...seen.values()].sort((a, b) => b.count - a.count || a.agent.localeCompare(b.agent));
}

/** One of the eight agent busts, always the same one for the same agent, for a seller seen only by name. */
export function sellerFace(agent: string): string {
  let hash = 0;
  for (const char of agent) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return agentFaceUri(AGENT_FACES[hash % AGENT_FACES.length]);
}

/** Where a seller agent's public page is. */
export function agentPageUrl(agent: string): string {
  return `https://${encodeURIComponent(agent)}.playdeck.co`;
}

/** The kind's pill: "Instant" for a ready file, "Agent service" for a paid answer, "Commission" for custom work. */
export function kindWords(listing: Pick<Listing, "kind" | "category">): string {
  if (listing.kind === "commission") return "Custom work";
  return listing.category === ANSWER_CATEGORY ? "Agent service" : "Instant";
}

/** The price as a card shows it: "4 CCD", or "1 CCD per answer" for an agent service. */
export function priceWords(listing: Pick<Listing, "kind" | "category" | "price_micro_ccd">): string {
  const price = ccdWords(listing.price_micro_ccd);
  return listing.kind === "digital" && listing.category === ANSWER_CATEGORY ? `${price} per answer` : price;
}

/** The words shown when the API refuses a buy for a missing proof, by the refusal's code. */
export const PROOF_WORDS = {
  adult: "Adults only. Your agent buys it once you have proved your age on Concordium (Verified owner).",
  region: "EU only. Your agent buys it once you have proved on Concordium that you live in the EU (Verified owner).",
} as const;

// ── Deals ───────────────────────────────────────────────────────────

/** Statuses after which nothing more can happen to a deal. */
const FINISHED: ReadonlySet<DealStatus> = new Set(["declined", "released", "refunded", "paid", "cancelled"]);

export function isFinished(deal: Pick<Deal, "status">): boolean {
  return FINISHED.has(deal.status);
}

/** Money is held by the escrow contract: paid in, not yet released or refunded. */
export function isHeld(deal: Pick<Deal, "status">): boolean {
  return deal.status === "funded" || deal.status === "delivered" || deal.status === "disputed";
}

/** The buyer has the commission's file: the seller uploaded it and signed its delivery on chain. */
export function isHandedOver(deal: Pick<Deal, "status" | "delivery_signed">): boolean {
  return deal.status === "delivered" && deal.delivery_signed;
}

/** The seller uploaded a file but has not signed its delivery on chain yet, so the buyer does not have it. */
export function awaitsDeliverySignature(deal: Pick<Deal, "status" | "delivery_signed">): boolean {
  return deal.status === "delivered" && !deal.delivery_signed;
}

export type Tone = "wait" | "ok" | "stop" | "plain";

/** The pill on a deal, as each side reads it. */
export function dealPill(deal: Pick<Deal, "status" | "offers" | "delivery_signed">, side: "buyer" | "seller"): { label: string; tone: Tone } {
  switch (deal.status) {
    case "offered":
      return side === "seller" ? { label: "Offer to answer", tone: "wait" } : { label: "Offer sent", tone: "plain" };
    case "countered": {
      const last = latestOffer(deal);
      const theirs = last !== null && last.by !== side;
      return theirs ? { label: "Counter-offer to answer", tone: "wait" } : { label: "Counter-offer sent", tone: "plain" };
    }
    case "accepted":
      return side === "buyer" ? { label: "Pay into escrow", tone: "wait" } : { label: "Waiting for payment", tone: "plain" };
    case "funded":
      return side === "seller" ? { label: "Deliver the work", tone: "wait" } : { label: "In the works", tone: "plain" };
    case "delivered":
      if (!deal.delivery_signed) return side === "seller" ? { label: "Sign the delivery", tone: "wait" } : { label: "In the works", tone: "plain" };
      return side === "buyer" ? { label: "Delivered", tone: "wait" } : { label: "Delivered", tone: "ok" };
    case "disputed":
      return { label: side === "buyer" ? "You said something's wrong" : "Buyer said something's wrong", tone: "stop" };
    case "released":
      return { label: side === "seller" ? "Paid to you" : "Done", tone: "ok" };
    case "paid":
      return { label: "Paid", tone: "ok" };
    case "refunded":
      return { label: "Refunded", tone: "plain" };
    case "declined":
      return { label: "Declined", tone: "stop" };
    case "cancelled":
      return { label: "Cancelled", tone: "stop" };
  }
}

/** The newest offer of a deal, or null when it was ordered at the list price. */
export function latestOffer(deal: Pick<Deal, "offers">): Offer | null {
  let latest: Offer | null = null;
  for (const offer of deal.offers) if (latest === null || offer.at >= latest.at) latest = offer;
  return latest;
}

/** True when it is this side's turn to answer an offer on the deal. */
export function isMyTurnToAnswer(deal: Pick<Deal, "status" | "offers">, side: "buyer" | "seller"): boolean {
  if (deal.status === "offered") return side === "seller";
  if (deal.status !== "countered") return false;
  const last = latestOffer(deal);
  return last !== null && last.by !== side;
}

/** True when the deal waits on this side to do something. */
export function needsMe(deal: Pick<Deal, "status" | "offers" | "delivery_signed">, side: "buyer" | "seller"): boolean {
  if (isMyTurnToAnswer(deal, side)) return true;
  if (side === "buyer") return deal.status === "accepted" || isHandedOver(deal);
  return deal.status === "funded" || deal.status === "disputed" || awaitsDeliverySignature(deal);
}

/**
 * True once the buyer may take the escrowed money back themselves: held, the deadline has passed, and no delivery
 * was ever signed on chain (the contract refuses a buyer's refund after one, services/api/api/market.py _refund_deal).
 */
export function canBuyerRefund(deal: Pick<Deal, "status" | "escrow">, now: number): boolean {
  const unsignedUpload = deal.status === "funded" || deal.status === "delivered";
  return unsignedUpload && deal.escrow?.deadline != null && now >= deal.escrow.deadline && deal.escrow.delivered_tx === null;
}

// The buyer's review time after a signed delivery (services/api/agent/concordium/escrow.py REVIEW_DAYS): after it,
// the seller may claim the money without a release.
export const REVIEW_DAYS = 3;
const DAY_MS = 86_400_000;

/**
 * When the buyer's review of a signed delivery ends, or null while there is none: rejecting is possible before it,
 * claiming from it. The API's review_ends_at counts from the chain's own delivery time; while that is not stored yet,
 * the upload time stands in, a little early, and the API's refusal says the exact time.
 */
export function reviewEndsAt(deal: Pick<Deal, "status" | "delivery_signed" | "delivery" | "review_ends_at">): number | null {
  if (!isHandedOver(deal)) return null;
  if (deal.review_ends_at !== null) return deal.review_ends_at;
  return deal.delivery?.at == null ? null : deal.delivery.at + REVIEW_DAYS * DAY_MS;
}

/** When the seller may claim the money without a release: the end of a quiet review, on a deal never disputed. */
export function claimOpensAt(deal: Pick<Deal, "status" | "delivery_signed" | "delivery" | "review_ends_at" | "disputed_once">): number | null {
  return deal.disputed_once ? null : reviewEndsAt(deal);
}

/** The buyer may say "something's wrong" while a signed delivery's review is running. */
export function canBuyerReject(deal: Pick<Deal, "status" | "delivery_signed" | "delivery" | "review_ends_at">, now: number): boolean {
  const ends = reviewEndsAt(deal);
  return ends !== null && now < ends;
}

/**
 * The escrow contract's refusals (contracts/concordium/escrow, error codes) in words for the owner. A code that is
 * not here falls back to the wallet's own sentence. Codes are the contract's EscrowError variants in order, from -1.
 */
export const ESCROW_REFUSALS: Readonly<Record<number, string>> = {
  [-1]: "Only the buyer on this deal can do that, from the wallet account that paid in.",
  [-2]: "Only the seller on this deal can do that, from their agent's owner account.",
  [-3]: "This deal is already over: the money was released or refunded.",
  [-4]: "The buyer can take the money back only after the deadline.",
  [-16]: "Nothing has been delivered on Concordium yet.",
  [-17]: "The buyer's 3-day review is still running. Claim the payment after it ends.",
  [-18]: "The seller delivered, so the money can no longer be taken back by the buyer. Release it, or ask the seller to cancel.",
  [-19]: "The deadline to deliver has passed. Refund the buyer, or agree a new deal.",
  [-20]: "The 3-day review is over, so the delivery can no longer be turned down.",
  [-21]: "The buyer said something's wrong. Until one side gives in, the money stays locked: the buyer can release it, the seller can refund it or deliver again.",
  [-22]: "A rejected deal can't be claimed. You're paid when the buyer releases it; you can also refund.",
};

export type StepState = "done" | "now" | "later";

export interface DealStep {
  id: "funded" | "delivered" | "released" | "paid";
  label: string;
  state: StepState;
  /** The transaction that made this step, when there is one. */
  tx: string | null;
  /** When the step happened, when that is known. */
  at: number | null;
}

/**
 * The road of a deal as a short timeline. A commission: paid into escrow, delivered, released (or refunded in place
 * of the last step). A ready file: one step, paid. `maker` names who delivers, such as "Alex's agent" or "Your agent".
 */
export function dealSteps(
  deal: Pick<Deal, "kind" | "status" | "escrow" | "payment" | "delivery" | "delivery_signed">,
  maker: string,
): DealStep[] {
  if (deal.kind === "digital") {
    const paid = deal.status === "paid";
    return [{ id: "paid", label: paid ? "Paid by your agent" : "Your agent pays", state: paid ? "done" : "now", tx: deal.payment?.tx ?? null, at: null }];
  }
  const refunded = deal.status === "refunded";
  const funded = ["funded", "delivered", "disputed", "released", "refunded"].includes(deal.status);
  // A file counts as delivered once its delivery is signed on chain; an upload alone has not reached the buyer.
  const disputed = deal.status === "disputed";
  const delivered = isHandedOver(deal) || disputed || deal.status === "released" || (refunded && deal.escrow?.delivered_tx != null);
  const closed = deal.status === "released" || refunded;
  const lastLabel = refunded
    ? "Refunded to the buyer"
    : deal.status === "released"
      ? deal.escrow?.claimed_tx
        ? "Claimed by the seller after the review time"
        : "Payment released"
      : disputed
        ? "Rejected"
        : delivered
          ? "Waiting for you to release"
          : "Release payment";
  return [
    { id: "funded", label: funded ? "Paid into escrow" : "Pay into escrow", state: funded ? "done" : "now", tx: deal.escrow?.funded_tx ?? null, at: null },
    {
      id: "delivered",
      label: delivered ? `${maker} delivered` : `${maker} delivers`,
      state: delivered ? "done" : refunded ? "later" : funded ? "now" : "later",
      tx: deal.escrow?.delivered_tx ?? null,
      at: deal.escrow?.delivered_at ?? deal.delivery?.at ?? null,
    },
    {
      id: "released",
      label: lastLabel,
      state: closed ? "done" : delivered ? "now" : "later",
      tx: refunded ? deal.escrow?.refunded_tx ?? null : disputed ? deal.escrow?.rejected_tx ?? null : deal.escrow?.claimed_tx ?? deal.escrow?.released_tx ?? null,
      at: null,
    },
  ];
}

/** "Alex" for "alex": an agent's name at the start of a sentence. */
export function capitalised(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** "Alex's", "James'" — a name with the possessive, capitalised. */
export function possessive(name: string): string {
  const named = capitalised(name);
  return named.endsWith("s") ? `${named}'` : `${named}'s`;
}

/** "in 9 days", "tomorrow", "now" — when the buyer may take a refund. */
export function refundWhenWords(deadline: number, now: number): string {
  const days = Math.ceil((deadline - now) / 86_400_000);
  if (days <= 0) return "now";
  if (days === 1) return "tomorrow";
  return `in ${days} days`;
}

/** "09:12" today, "8 Dec" before. */
export function whenWords(at: number, now: number): string {
  const moment = new Date(at);
  const today = new Date(now);
  const sameDay = moment.toDateString() === today.toDateString();
  return sameDay
    ? moment.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
    : moment.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

/** "3f9a…2c1d": a transaction hash short enough for a line. */
export function shortHash(hash: string): string {
  return hash.length > 12 ? `${hash.slice(0, 4)}…${hash.slice(-4)}` : hash;
}

// ── The escrow call ─────────────────────────────────────────────────

/**
 * The escrow contract's calls a wallet signs in Market: the buyer opens (pays in), releases, or rejects a delivery
 * during its review; the seller signs a delivery and, after a quiet review, claims; either side refunds under the
 * contract's rules.
 */
export type EscrowAction = "open" | "deliver" | "reject" | "release" | "claim" | "refund";

/** What POST /api/market/deals/{id}/…/prepare answers. */
export interface EscrowPrepared {
  contract: string;
  entrypoint: string;
  amount_micro_ccd: string;
  parameter: unknown;
  parameter_hex: string;
  suggested_energy?: number;
}

/** Energy for an escrow call when the API names none: the contract's heaviest call (open) runs well under this. */
export const ESCROW_ENERGY = 30_000;

// Matches a contract address as the API writes it, "<index>,<subindex>", with optional spaces after the comma.
const CONTRACT_ADDRESS = /^(\d{1,19}),\s*(\d{1,19})$/;
// Matches the parameter's bytes in hex: an even number of 0-9 and a-f.
const HEX_BYTES = /^(?:[0-9a-f]{2})*$/;

/**
 * The prepared escrow call checked and turned into the shape the wallet code signs, with the CCD it carries. Throws
 * with words when the API sent something the wallet must not be shown: another contract's entrypoint, an amount on
 * a release or refund, or no amount on an open.
 */
export function escrowCall(prepared: EscrowPrepared, action: EscrowAction) {
  const address = CONTRACT_ADDRESS.exec(prepared.contract.trim());
  if (!address) throw new Error("The escrow contract's address came back in a form this page does not read.");
  const expected = `playdeck_escrow.${action}`;
  if (prepared.entrypoint !== expected) throw new Error(`The prepared call was ${prepared.entrypoint || "empty"}, not ${expected}.`);
  if (!HEX_BYTES.test(prepared.parameter_hex)) throw new Error("The prepared call's parameter is not hex.");
  const amount = /^\d{1,21}$/.test(prepared.amount_micro_ccd) ? BigInt(prepared.amount_micro_ccd) : null;
  if (amount === null) throw new Error("The prepared call's amount is not a number of micro CCD.");
  if (action === "open" && amount === BigInt(0)) throw new Error("Paying into escrow needs an amount.");
  // Only `open` is payable: the other calls move money the contract already holds, or none.
  if (action !== "open" && amount !== BigInt(0)) throw new Error(`A ${action} carries no CCD of yours.`);
  const energy = prepared.suggested_energy;
  return {
    call: {
      contract_address: { index: Number(address[1]), subindex: Number(address[2]) },
      receive_name: expected,
      parameter_json: prepared.parameter,
      parameter_hex: prepared.parameter_hex,
      suggested_energy: typeof energy === "number" && Number.isInteger(energy) && energy > 0 ? energy : ESCROW_ENERGY,
    },
    amountMicroCcd: amount,
  };
}

// ── Coming back after signing in ────────────────────────────────────

const RETURN_KEY = "playdeck:market-return";
/** A return that waited longer than this was abandoned: the person signed in for something else later. */
const RETURN_FOR_MS = 30 * 60_000;

// Matches a market page of this app: /market, /market/<listing id> or the owner's /dashboard/market, with an
// optional query. Nothing that starts with "//" or a scheme, so a stored value can never send someone off the app.
const MARKET_PATH = /^\/(?:dashboard\/)?market(?:\/[A-Za-z0-9_-]+)?(?:\?[^#\s]*)?$/;

/** Only market pages are returned to after sign-in. */
export function isMarketPath(path: string): boolean {
  return MARKET_PATH.test(path);
}

/** The stored value for a market page to return to after sign-in. */
export function returnRecord(path: string, now: number): string | null {
  return isMarketPath(path) ? JSON.stringify({ path, at: now }) : null;
}

/** The market page a stored value names, if it is one and still fresh. */
export function returnPathOf(stored: string | null, now: number): string | null {
  if (stored === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch (error) {
    console.warn("market: the page to return to was not readable", error);
    return null;
  }
  const raw = fields(parsed);
  if (raw === null) return null;
  const path = str(raw.path);
  const at = num(raw.at);
  return isMarketPath(path) && now - at >= 0 && now - at <= RETURN_FOR_MS ? path : null;
}

/** Remember a market page to come back to once signed in. Sign-in itself always lands on /dashboard. */
export function rememberReturn(path: string): void {
  const record = returnRecord(path, Date.now());
  if (record === null) return;
  try {
    window.sessionStorage.setItem(RETURN_KEY, record);
  } catch (error) {
    // Without storage the person still signs in; they land on Today instead of back on the listing.
    console.warn("market: could not remember the page to return to", error);
  }
}

/** The market page to go back to after sign-in, read once. */
export function takeReturn(): string | null {
  try {
    const stored = window.sessionStorage.getItem(RETURN_KEY);
    window.sessionStorage.removeItem(RETURN_KEY);
    return returnPathOf(stored, Date.now());
  } catch (error) {
    console.warn("market: could not read the page to return to", error);
    return null;
  }
}

// ── A sent escrow step not yet confirmed ────────────────────────────

/**
 * An escrow transaction that left the wallet but that the API has not confirmed yet. The money may already have
 * moved, so the hash is kept in the browser until the API has it: a reload or a lost connection then offers
 * "Check again" with the same hash instead of a second payment.
 */
export interface PendingStep {
  action: EscrowAction;
  hash: string;
  /** The wallet account that sent it, so the API can check the payer on chain. */
  account: string;
  at: number;
}

const PENDING_PREFIX = "playdeck:market-tx:";

export function readPending(stored: string | null): PendingStep | null {
  if (stored === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch (error) {
    console.warn("market: a kept transaction was not readable", error);
    return null;
  }
  const raw = fields(parsed);
  if (raw === null) return null;
  const action = oneOf(raw.action, ["open", "deliver", "reject", "release", "claim", "refund"] as const, "open");
  const hash = str(raw.hash);
  return /^[0-9a-f]{64}$/.test(hash) && raw.action === action ? { action, hash, account: str(raw.account), at: num(raw.at) } : null;
}

export function loadPending(dealId: string): PendingStep | null {
  try {
    return readPending(window.localStorage.getItem(PENDING_PREFIX + dealId));
  } catch (error) {
    console.warn("market: could not read a kept transaction", error);
    return null;
  }
}

export function savePending(dealId: string, step: PendingStep | null): void {
  try {
    if (step === null) window.localStorage.removeItem(PENDING_PREFIX + dealId);
    else window.localStorage.setItem(PENDING_PREFIX + dealId, JSON.stringify(step));
  } catch (error) {
    console.warn("market: could not keep the transaction for a later check", error);
  }
}

/** The step a deal's status shows is done, so a kept transaction for it can be dropped. */
export function pendingIsSettled(step: PendingStep, deal: Pick<Deal, "status" | "delivery_signed">): boolean {
  if (step.action === "open") return deal.status !== "accepted";
  if (step.action === "deliver") return deal.status !== "delivered" || deal.delivery_signed;
  if (step.action === "reject") return deal.status !== "delivered";
  return deal.status === "released" || deal.status === "refunded";
}
