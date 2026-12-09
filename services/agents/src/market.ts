import type { ExecResult } from "./computer";
import { field } from "./http";
import { isWellFormedName } from "./names";

/*
 * Playdeck Market (MARKET-SPEC.md sections 1 and 4): what the body accepts as a listing, a photo or a deal, and which
 * deal moves are allowed. Pure: no binding is touched here, so every rule is tested on its own. Storage is in
 * market-store.ts, routes in market-handlers.ts. Amounts are micro CCD as bigints: money is never a float.
 */

/*
 * Digital first (MARKET-SPEC section 7): `digital` is a ready file, bought at once over x402 and sold any number of
 * times; `commission` is custom digital work, paid into escrow and delivered later as a file.
 */
export const KINDS = ["digital", "commission"] as const;
export type Kind = (typeof KINDS)[number];
export const CATEGORIES = ["data", "reports", "design", "templates", "code", "media", "courses", "agent-services", "games", "passes", "other"] as const;
export type Category = (typeof CATEGORIES)[number];
/* Paid per answer from the seller's agent: the one digital category with no file to hand over. */
const ANSWER_CATEGORY: Category = "agent-services";
/* A listing limited to buyers whose owner holds a fresh proof of living in this region. */
export const REGIONS = ["EU"] as const;
export type Region = (typeof REGIONS)[number];
export const LISTING_STATUSES = ["active", "reserved", "sold", "withdrawn"] as const;
export type ListingStatus = (typeof LISTING_STATUSES)[number];
export const DEAL_STATUSES = ["offered", "countered", "accepted", "declined", "funded", "delivered", "disputed", "released", "refunded", "paid", "cancelled"] as const;
export type DealStatus = (typeof DEAL_STATUSES)[number];
/* Deals that still hold something open: they count against a buyer's limit, and keep a listing from being deleted. */
export const OPEN_DEAL_STATUSES = ["offered", "countered", "accepted", "funded", "delivered", "disputed"] as const satisfies readonly DealStatus[];
export const OFFER_SIDES = ["buyer", "seller"] as const;
export type OfferSide = (typeof OFFER_SIDES)[number];
export const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export type PhotoType = (typeof PHOTO_TYPES)[number];

/* Spec section 1 limits. */
export const MAX_ACTIVE_LISTINGS = 30;
export const MAX_PHOTOS = 6;
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
export const MAX_OPEN_DEALS_PER_BUYER = 20;
/* 100,000 CCD in micro CCD (1 CCD = 1,000,000 micro CCD). */
export const MAX_PRICE_MICRO_CCD = 100_000n * 1_000_000n;
/* A haggle that runs past this many offers is not a haggle any more; it also bounds the JSON kept per deal. */
export const MAX_OFFERS = 20;
/*
 * A digital item's file. Its bytes come back from the computer to the body in one RPC answer, which must stay well
 * inside the RPC message limit (src/computer.ts, MAX_RAW_STDOUT_BYTES).
 */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
/* A commission's delivered file (spec section 7). It is uploaded by the API in one request and held whole once. */
export const MAX_DELIVERY_BYTES = 25 * 1024 * 1024;
/* A file uploaded straight to a listing (the seller's computer off) has the delivery upload's cap, not the copy's. */
export const MAX_UPLOAD_FILE_BYTES = MAX_DELIVERY_BYTES;
/* Long enough to read a 20 MB file from the computer's disk many times over; it is charged as computer seconds. */
export const FILE_EXPORT_TIMEOUT_SEC = 60;

const TITLE_MIN = 3;
const TITLE_MAX = 80;
const DESCRIPTION_MAX = 2000;
const LOCATION_MAX = 60;
const NOTE_MAX = 280;
const FILE_NAME_MAX = 120;
const FILE_PATH_MAX = 512;
const FILE_PATH_SEGMENTS_MAX = 16;
const QUERY_MAX = 80;
export const DEFAULT_PAGE_LIMIT = 24;
export const MAX_PAGE_LIMIT = 50;

/* Matches the ids the body makes: a prefix and 16 lowercase hex digits (8 random bytes). */
export const LISTING_ID_PATTERN = /^lst_[0-9a-f]{16}$/;
export const DEAL_ID_PATTERN = /^dl_[0-9a-f]{16}$/;
export const PHOTO_ID_PATTERN = /^ph_[0-9a-f]{16}$/;
/* Matches a price: 1 to 12 decimal digits, no sign or leading zero (12 digits holds 100,000 CCD in micro CCD). */
const AMOUNT_PATTERN = /^[1-9][0-9]{0,11}$/;
/* Matches a user id as handlers.ts accepts it: a letter or digit, then up to 63 letters, digits, "_" or "-". */
const USER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/* Matches a control character a one-line field must not hold: C0 controls (tab and newline included) and DEL. */
const LINE_CONTROL = /[\u0000-\u001F\u007F]/;
/* Matches a control character text with lines must not hold: C0 controls except tab and newline, and DEL. */
const TEXT_CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F]/;
/*
 * Matches one segment of a workspace path: letters, digits, ".", "_", "-" and spaces. No quote, "$", "`" or "\", so a
 * checked path can sit inside single quotes in the copy script below and never end them.
 */
const PATH_SEGMENT = /^[A-Za-z0-9._ -]+$/;
/* A Concordium transaction hash: SHA-256 in lowercase hex. */
const TX_HASH_PATTERN = /^[0-9a-f]{64}$/;
/* A contract address as "<index>,<subindex>", each up to 20 digits (a u64). */
const CONTRACT_PATTERN = /^[0-9]{1,20},[0-9]{1,20}$/;
/* An asset code in a payment: 1 to 16 letters or digits ("CCD"). */
const ASSET_PATTERN = /^[A-Za-z0-9]{1,16}$/;
/* A browse cursor: "<created_at>.<listing id>" of the last listing of the page before. */
const CURSOR_PATTERN = /^([0-9]{1,15})\.(lst_[0-9a-f]{16})$/;
/* A page size: 1 to 2 digits with no leading zero. */
const LIMIT_PATTERN = /^[1-9][0-9]?$/;

export function oneOf<T extends string>(allowed: readonly T[], value: unknown): T | null {
  return allowed.find((candidate) => candidate === value) ?? null;
}

export function isOpenDeal(status: DealStatus): boolean {
  return (OPEN_DEAL_STATUSES as readonly DealStatus[]).includes(status);
}

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function newListingId(): string {
  return `lst_${randomHex(8)}`;
}

export function newDealId(): string {
  return `dl_${randomHex(8)}`;
}

/** A fresh part for an object key, so a stored file is never written over while a committed row points at it. */
export function newObjectSuffix(): string {
  return randomHex(8);
}

/** Hex SHA-256 of stored bytes: what escrow v2 records on chain for a delivery, and what a download can be checked against. */
export async function sha256OfBytes(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function newPhotoId(): string {
  return `ph_${randomHex(8)}`;
}

/** A deal's write token (see `rev` in migrations/0002_market.sql). */
export function newRev(): string {
  return randomHex(8);
}

/** Length in characters as people count them, so an emoji is one, not two. */
function characters(value: string): number {
  return [...value].length;
}

export function isUserId(value: unknown): value is string {
  return typeof value === "string" && USER_ID_PATTERN.test(value);
}

/** A price or offer in micro CCD: a string of digits, more than 0 and at most 100,000 CCD. */
export function parseAmount(value: unknown): bigint | null {
  if (typeof value !== "string" || !AMOUNT_PATTERN.test(value)) return null;
  const amount = BigInt(value);
  return amount <= MAX_PRICE_MICRO_CCD ? amount : null;
}

// ── Listings ─────────────────────────────────────────────────────────

export interface ListingFields {
  readonly title: string;
  readonly description: string;
  readonly kind: Kind;
  readonly category: Category;
  readonly price: bigint;
  readonly adultOnly: boolean;
  readonly regionOnly: Region | null;
  /** Kept and returned, never shown on a public page (spec section 7). */
  readonly location: string | null;
  /** A path inside the agent's /workspace, relative to it; digital only. */
  readonly filePath: string | null;
}

export type FieldCheck<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

function fail<T>(error: string): FieldCheck<T> {
  return { ok: false, error };
}

function pass<T>(value: T): FieldCheck<T> {
  return { ok: true, value };
}

function checkTitle(value: unknown): FieldCheck<string> {
  if (typeof value !== "string") return fail("title_invalid");
  const title = value.trim();
  const length = characters(title);
  return length >= TITLE_MIN && length <= TITLE_MAX && !LINE_CONTROL.test(title) ? pass(title) : fail("title_invalid");
}

function checkDescription(value: unknown): FieldCheck<string> {
  if (value === undefined || value === null) return pass("");
  if (typeof value !== "string") return fail("description_invalid");
  const description = value.trim();
  return characters(description) <= DESCRIPTION_MAX && !TEXT_CONTROL.test(description)
    ? pass(description)
    : fail("description_invalid");
}

function checkLocation(value: unknown): FieldCheck<string | null> {
  if (value === undefined || value === null) return pass(null);
  if (typeof value !== "string") return fail("location_invalid");
  const location = value.trim();
  if (location === "") return pass(null);
  return characters(location) <= LOCATION_MAX && !LINE_CONTROL.test(location) ? pass(location) : fail("location_invalid");
}

function checkRegionOnly(value: unknown): FieldCheck<Region | null> {
  if (value === undefined || value === null) return pass(null);
  const region = oneOf(REGIONS, value);
  return region === null ? fail("region_only_invalid") : pass(region);
}

function checkAdultOnly(value: unknown): FieldCheck<boolean> {
  if (value === undefined || value === null) return pass(false);
  return typeof value === "boolean" ? pass(value) : fail("adult_only_invalid");
}

/**
 * A file in the agent's /workspace, as a path relative to it: "brand-pack.zip", "out/pack.zip" or
 * "/workspace/out/pack.zip". Null for anything that could leave /workspace or break out of the copy script's quotes.
 */
export function parseWorkspacePath(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > FILE_PATH_MAX) return null;
  const relative = value.startsWith("/workspace/") ? value.slice("/workspace/".length) : value;
  const segments = relative.split("/");
  if (segments.length > FILE_PATH_SEGMENTS_MAX) return null;
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === ".." || !PATH_SEGMENT.test(segment)) return null;
  }
  const name = segments.at(-1) ?? "";
  return name.trim() === "" || name.length > FILE_NAME_MAX ? null : relative;
}

/** A file name on its own (a delivery's X-File-Name): one path segment, never "." or "..". */
export function parseFileName(value: unknown): string | null {
  if (typeof value !== "string" || value.length > FILE_NAME_MAX || !PATH_SEGMENT.test(value)) return null;
  return value.trim() === "" || value === "." || value === ".." ? null : value;
}

export function fileNameOf(relativePath: string): string {
  return relativePath.split("/").at(-1) ?? relativePath;
}

/** Every field of a new listing, checked. Kind decides the file: digital needs one (but per-answer services), a commission none. */
/**
 * `uploaded`: the file's bytes came with the request (a direct upload, for when the agent's computer is off), so a
 * digital listing needs no `file_path`, and must not have one as well.
 */
export function parseNewListing(body: object, options: { readonly uploaded: boolean } = { uploaded: false }): FieldCheck<ListingFields> {
  const title = checkTitle(field(body, "title"));
  if (!title.ok) return title;
  const description = checkDescription(field(body, "description"));
  if (!description.ok) return description;
  const kind = oneOf(KINDS, field(body, "kind"));
  if (kind === null) return fail("kind_invalid");
  const category = oneOf(CATEGORIES, field(body, "category"));
  if (category === null) return fail("category_invalid");
  const price = parseAmount(field(body, "price_micro_ccd"));
  if (price === null) return fail("price_invalid");
  const adultOnly = checkAdultOnly(field(body, "adult_only"));
  if (!adultOnly.ok) return adultOnly;
  const regionOnly = checkRegionOnly(field(body, "region_only"));
  if (!regionOnly.ok) return regionOnly;
  const location = checkLocation(field(body, "location"));
  if (!location.ok) return location;
  const rawPath = field(body, "file_path");
  const filePath = rawPath === undefined || rawPath === null ? null : parseWorkspacePath(rawPath);
  if (rawPath !== undefined && rawPath !== null && filePath === null) return fail("file_path_invalid");
  if (options.uploaded && filePath !== null) return fail("file_path_with_upload");
  const shaped = shapeByKind(kind, category, filePath !== null || options.uploaded);
  if (!shaped.ok) return shaped;
  return pass({
    title: title.value,
    description: description.value,
    kind,
    category,
    price,
    adultOnly: adultOnly.value,
    regionOnly: regionOnly.value,
    location: location.value,
    filePath,
  });
}

function shapeByKind(kind: Kind, category: Category, hasFile: boolean): FieldCheck<null> {
  if (kind === "digital" && !hasFile && category !== ANSWER_CATEGORY) return fail("file_path_required");
  // A commission's file is made after the sale and arrives through its delivery.
  if (kind === "commission" && hasFile) return fail("file_path_not_for_commission");
  return pass(null);
}

export interface ListingPatch {
  readonly title?: string;
  readonly description?: string;
  readonly kind?: Kind;
  readonly category?: Category;
  readonly price?: bigint;
  readonly adultOnly?: boolean;
  /** null clears it. */
  readonly regionOnly?: Region | null;
  /** null clears it. */
  readonly location?: string | null;
  readonly filePath?: string;
  readonly status?: "active" | "withdrawn";
}

const PATCH_KEYS = ["title", "description", "kind", "category", "price_micro_ccd", "adult_only", "region_only", "location", "file_path", "status"];

/** The fields a PATCH sends, each checked; fields it leaves out stay as they are. At least one field must be sent. */
export function parseListingPatch(body: object): FieldCheck<ListingPatch> {
  if (!PATCH_KEYS.some((key) => field(body, key) !== undefined)) return fail("nothing_to_change");
  const patch: { -readonly [K in keyof ListingPatch]: ListingPatch[K] } = {};
  const has = (key: string): boolean => field(body, key) !== undefined;
  if (has("title")) {
    const title = checkTitle(field(body, "title"));
    if (!title.ok) return title;
    patch.title = title.value;
  }
  if (has("description")) {
    const description = checkDescription(field(body, "description"));
    if (!description.ok) return description;
    patch.description = description.value;
  }
  if (has("kind")) {
    const kind = oneOf(KINDS, field(body, "kind"));
    if (kind === null) return fail("kind_invalid");
    patch.kind = kind;
  }
  if (has("category")) {
    const category = oneOf(CATEGORIES, field(body, "category"));
    if (category === null) return fail("category_invalid");
    patch.category = category;
  }
  if (has("price_micro_ccd")) {
    const price = parseAmount(field(body, "price_micro_ccd"));
    if (price === null) return fail("price_invalid");
    patch.price = price;
  }
  if (has("adult_only")) {
    const adultOnly = field(body, "adult_only");
    if (typeof adultOnly !== "boolean") return fail("adult_only_invalid");
    patch.adultOnly = adultOnly;
  }
  if (has("region_only")) {
    const regionOnly = checkRegionOnly(field(body, "region_only"));
    if (!regionOnly.ok) return regionOnly;
    patch.regionOnly = regionOnly.value;
  }
  if (has("location")) {
    const location = checkLocation(field(body, "location"));
    if (!location.ok) return location;
    patch.location = location.value;
  }
  if (has("file_path")) {
    const filePath = parseWorkspacePath(field(body, "file_path"));
    if (filePath === null) return fail("file_path_invalid");
    patch.filePath = filePath;
  }
  if (has("status")) {
    const status = oneOf(["active", "withdrawn"] as const, field(body, "status"));
    if (status === null) return fail("status_invalid");
    patch.status = status;
  }
  return pass(patch);
}

/** Whether the listing a patch would leave keeps a file, and whether its kind, category and file still fit together. */
export function checkPatchedShape(
  current: { readonly kind: Kind; readonly category: Category; readonly hasFile: boolean },
  patch: ListingPatch,
): FieldCheck<{ readonly keepsFile: boolean }> {
  const kind = patch.kind ?? current.kind;
  // A commission never keeps a file; a digital listing keeps the one it has unless a new one is sent.
  const keepsFile = kind === "digital" && current.hasFile && patch.filePath === undefined;
  const shape = shapeByKind(kind, patch.category ?? current.category, keepsFile || patch.filePath !== undefined);
  return shape.ok ? pass({ keepsFile }) : shape;
}

// ── Photos ───────────────────────────────────────────────────────────

/** The image type a photo's own first bytes show, when it is one the market takes. */
export function sniffPhotoType(bytes: Uint8Array): PhotoType | null {
  const starts = (prefix: readonly number[], offset = 0): boolean => prefix.every((byte, index) => bytes[offset + index] === byte);
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  // RIFF....WEBP: "RIFF", a 4-byte size, then "WEBP".
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  return null;
}

/** The declared Content-Type, without parameters, when it is a photo type. */
export function declaredPhotoType(header: string | null): PhotoType | null {
  if (header === null) return null;
  return oneOf(PHOTO_TYPES, header.split(";")[0]?.trim().toLowerCase());
}

// ── Digital files ────────────────────────────────────────────────────

/*
 * Exit codes of the copy script. 3: the path resolves outside /workspace (a link pointing out). 4: no regular file
 * there. 5: larger than MAX_FILE_BYTES. Anything else non-zero is a failure of the copy itself.
 */
const EXIT_OUTSIDE = 3;
const EXIT_MISSING = 4;
const EXIT_TOO_LARGE = 5;

/**
 * The command that prints one workspace file's bytes. The path is resolved first, links included, and must still be a
 * regular file inside /workspace; the size is checked before a byte is read. `relativePath` must have passed
 * parseWorkspacePath, which keeps quotes out of it; this throws rather than splice anything else into a script.
 */
export function fileExportScript(relativePath: string): string {
  if (parseWorkspacePath(relativePath) !== relativePath) throw new Error("file export path was not checked");
  return [
    `f=$(realpath -e -- '/workspace/${relativePath}') || exit ${EXIT_MISSING}`,
    `case "$f" in /workspace/*) ;; *) exit ${EXIT_OUTSIDE} ;; esac`,
    `[ -f "$f" ] || exit ${EXIT_MISSING}`,
    `[ "$(stat -c %s -- "$f")" -le ${MAX_FILE_BYTES} ] || exit ${EXIT_TOO_LARGE}`,
    `exec cat -- "$f"`,
  ].join("\n");
}

export type FileExportFailure = "file_missing" | "file_outside_workspace" | "file_too_large" | "file_unreadable";

export type FileExport = { readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false; readonly reason: FileExportFailure };

/** What the copy command's result means. It ran with a raw capture of MAX_FILE_BYTES + 1, so a full capture is too large. */
export function readFileExport(result: ExecResult): FileExport {
  switch (result.exitCode) {
    case 0:
      break;
    case EXIT_OUTSIDE:
      return { ok: false, reason: "file_outside_workspace" };
    case EXIT_MISSING:
      return { ok: false, reason: "file_missing" };
    case EXIT_TOO_LARGE:
      return { ok: false, reason: "file_too_large" };
    default:
      return { ok: false, reason: "file_unreadable" };
  }
  const bytes = result.stdoutRaw;
  if (bytes === null || result.outputError !== null || result.timeLimitHit || result.deadlineExceeded) {
    return { ok: false, reason: "file_unreadable" };
  }
  // The file grew between the size check and the copy.
  if (result.stdoutTruncated || bytes.byteLength > MAX_FILE_BYTES) return { ok: false, reason: "file_too_large" };
  // A short read would hand a buyer a cut file; stdoutBytes counts every byte the command wrote.
  if (result.stdoutBytes !== bytes.byteLength) return { ok: false, reason: "file_unreadable" };
  return { ok: true, bytes };
}

// ── Deals ────────────────────────────────────────────────────────────

export interface Offer {
  readonly by: OfferSide;
  readonly amount: bigint;
  readonly note: string;
  readonly at: number;
}

export interface Escrow {
  readonly contract: string;
  readonly dealId: number;
  readonly deadline: number;
  readonly fundedTx: string | null;
  readonly releasedTx: string | null;
  readonly refundedTx: string | null;
  /* Escrow v2: the seller's latest on-chain delivery, the SHA-256 it signed, the buyer's latest rejection, and the
     seller's claim after the review window. A new delivery replaces the first three; a claim is final. */
  readonly deliveredTx: string | null;
  readonly deliveryHash: string | null;
  readonly rejectedTx: string | null;
  readonly claimedTx: string | null;
  /** Escrow v2: chain block time (ms) of the latest signed delivery; review and claim windows count from it. */
  readonly deliveredAt: number | null;
}

export interface Payment {
  readonly tx: string;
  readonly asset: string;
}

export interface Delivery {
  readonly file: string;
  /** Bytes; null when the caller did not say (a digital delivery recorded by the API). */
  readonly size: number | null;
  readonly at: number;
  /** Hex SHA-256 of the stored bytes, computed by the body; null when the body did not store them (sent by the API). */
  readonly sha256: string | null;
  /** The bucket key of the stored bytes, never shown outside the body; null when the body holds no copy. */
  readonly key: string | null;
}

function objectOf(value: unknown): object | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
}

function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function parseOffer(value: unknown, now: number): Offer | null {
  const offer = objectOf(value);
  if (offer === null) return null;
  const by = oneOf(OFFER_SIDES, field(offer, "by"));
  const amount = parseAmount(field(offer, "amount_micro_ccd"));
  const rawNote = field(offer, "note");
  const note = rawNote === undefined || rawNote === null ? "" : rawNote;
  if (by === null || amount === null || typeof note !== "string") return null;
  const trimmed = note.trim();
  if (characters(trimmed) > NOTE_MAX || TEXT_CONTROL.test(trimmed)) return null;
  const at = field(offer, "at");
  return { by, amount, note: trimmed, at: isTime(at) ? at : now };
}

/** A list of offers, each checked; null when any one fails or there are more than MAX_OFFERS. */
export function parseOffers(value: unknown, now: number): Offer[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_OFFERS) return null;
  const offers: Offer[] = [];
  for (const entry of value) {
    const offer = parseOffer(entry, now);
    if (offer === null) return null;
    offers.push(offer);
  }
  return offers;
}

function txOrNull(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === "string" && TX_HASH_PATTERN.test(value) ? value : undefined;
}

export function parseEscrow(value: unknown): Escrow | null {
  const escrow = objectOf(value);
  if (escrow === null) return null;
  const contract = field(escrow, "contract");
  const dealId = field(escrow, "deal_id");
  const deadline = field(escrow, "deadline");
  const fundedTx = txOrNull(field(escrow, "funded_tx"));
  const releasedTx = txOrNull(field(escrow, "released_tx"));
  const refundedTx = txOrNull(field(escrow, "refunded_tx"));
  const deliveredTx = txOrNull(field(escrow, "delivered_tx"));
  // A SHA-256 is 64 hex characters like a transaction hash, so the same check serves.
  const deliveryHash = txOrNull(field(escrow, "delivery_hash"));
  const rejectedTx = txOrNull(field(escrow, "rejected_tx"));
  const claimedTx = txOrNull(field(escrow, "claimed_tx"));
  if (deliveredTx === undefined || deliveryHash === undefined || rejectedTx === undefined || claimedTx === undefined) return null;
  const rawDeliveredAt = field(escrow, "delivered_at");
  const deliveredAt = rawDeliveredAt === undefined || rawDeliveredAt === null ? null : isTime(rawDeliveredAt) ? rawDeliveredAt : undefined;
  if (deliveredAt === undefined) return null;
  if (typeof contract !== "string" || !CONTRACT_PATTERN.test(contract)) return null;
  if (typeof dealId !== "number" || !Number.isSafeInteger(dealId) || dealId < 0) return null;
  if (!isTime(deadline) || fundedTx === undefined || releasedTx === undefined || refundedTx === undefined) return null;
  return { contract, dealId, deadline, fundedTx, releasedTx, refundedTx, deliveredTx, deliveryHash, rejectedTx, claimedTx, deliveredAt };
}

export function parsePayment(value: unknown): Payment | null {
  const payment = objectOf(value);
  if (payment === null) return null;
  const tx = field(payment, "tx");
  const asset = field(payment, "asset");
  if (typeof tx !== "string" || !TX_HASH_PATTERN.test(tx)) return null;
  if (typeof asset !== "string" || !ASSET_PATTERN.test(asset)) return null;
  return { tx, asset };
}

export function parseDelivery(value: unknown, now: number): Delivery | null {
  const delivery = objectOf(value);
  if (delivery === null) return null;
  const file = parseFileName(field(delivery, "file"));
  const size = field(delivery, "size");
  const at = field(delivery, "at");
  if (file === null) return null;
  if (size !== undefined && size !== null && (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0)) return null;
  // A caller names a file only: the bytes, their hash and where they are kept are the body's own word.
  return { file, size: typeof size === "number" ? size : null, at: isTime(at) ? at : now, sha256: null, key: null };
}

/** A buyer agent's name, or null for a buyer without one. Undefined when it is neither. */
export function parseBuyerAgent(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === "string" && isWellFormedName(value) ? value : undefined;
}

export interface DealState {
  readonly kind: Kind;
  readonly status: DealStatus;
  readonly amount: bigint;
  readonly offers: readonly Offer[];
  readonly escrow: Escrow | null;
  readonly payment: Payment | null;
  readonly delivery: Delivery | null;
}

export interface DealChange {
  readonly status?: DealStatus;
  /** Offers to add after the ones the deal has. */
  readonly offers: readonly Offer[];
  /** The agreed amount the caller expects after this change; checked, never taken over the offers. */
  readonly amount?: bigint;
  readonly escrow?: Escrow;
  readonly payment?: Payment;
  readonly delivery?: Delivery;
}

export interface DealRefusal {
  readonly ok: false;
  readonly status: 400 | 409;
  readonly error: string;
}

export type DealMove =
  | {
      readonly ok: true;
      readonly next: DealState;
      /** The move needs the listing still active: a deal is agreed only on what is still for sale. */
      readonly needsActiveListing: boolean;
    }
  | DealRefusal;

/*
 * Spec section 7, commission: offered <-> countered -> accepted -> funded -> delivered -> released; refunded from funded
 * or delivered (the buyer after the deadline, the seller any time); declined and cancelled end a haggle, and an
 * accepted deal can still be cancelled before it is funded. A release straight from funded is allowed: the buyer may
 * release on chain without a delivery through Playdeck, and this mirror records what the chain did. A delivered deal
 * may be delivered again (the seller replaces the file). Escrow v2: the buyer may reject a delivery on chain (disputed);
 * the seller answers with a new delivery, or the escrow ends released or refunded. Digital deals are born paid and never move. A status may be
 * sent again unchanged (a retry), which moves nothing. Listings never move with a deal: one listing takes any number.
 */
const NEXT_STATUSES: Readonly<Record<DealStatus, readonly DealStatus[]>> = {
  offered: ["countered", "accepted", "declined", "cancelled"],
  countered: ["offered", "accepted", "declined", "cancelled"],
  accepted: ["funded", "cancelled"],
  funded: ["delivered", "released", "refunded"],
  delivered: ["disputed", "released", "refunded"],
  disputed: ["delivered", "released", "refunded"],
  declined: [],
  released: [],
  refunded: [],
  paid: [],
  cancelled: [],
};

function refusal(status: 400 | 409, error: string): DealRefusal {
  return { ok: false, status, error };
}

/** The deal after `change`, or why the change is not allowed. Pure. */
export function moveDeal(current: DealState, change: DealChange): DealMove {
  const target = change.status ?? current.status;
  if (target !== current.status && !NEXT_STATUSES[current.status].includes(target)) return refusal(409, "status_not_allowed");
  const offers = moveOffers(current, target, change.offers);
  if (!offers.ok) return offers;
  const escrow = moveEscrow(current, target, change.escrow);
  if (!escrow.ok) return escrow;
  const paid = movePaid(current, change);
  if (!paid.ok) return paid;
  const delivery = moveDelivery(current, target, change.delivery);
  if (!delivery.ok) return delivery;
  const allOffers = [...current.offers, ...change.offers];
  // While haggling the amount is the newest offer; once accepted it is the agreed price and moves no more.
  const amount = change.offers.length > 0 ? (allOffers.at(-1)?.amount ?? current.amount) : current.amount;
  if (change.amount !== undefined && change.amount !== amount) return refusal(400, "amount_mismatch");
  const next: DealState = {
    kind: current.kind,
    status: target,
    amount,
    offers: allOffers,
    escrow: escrow.value,
    payment: paid.value,
    delivery: delivery.value,
  };
  return { ok: true, next, needsActiveListing: target === "accepted" && current.status !== "accepted" };
}

function moveOffers(current: DealState, target: DealStatus, added: readonly Offer[]): { readonly ok: true } | DealRefusal {
  if (added.length === 0) {
    // A counter is an offer: moving to countered or back to offered needs the new one.
    if (target !== current.status && (target === "countered" || target === "offered")) return refusal(400, "offer_required");
    return { ok: true };
  }
  // An offer may come with the accept that takes it (the API sends the agreed price as an offer).
  if (target === "accepted" && current.status !== "accepted") return { ok: true };
  if (target !== "offered" && target !== "countered") return refusal(409, "offers_closed");
  if (current.offers.length + added.length > MAX_OFFERS) return refusal(409, "offer_limit");
  // offered means the buyer spoke last, countered the seller.
  const side: OfferSide = target === "offered" ? "buyer" : "seller";
  if (added.at(-1)?.by !== side) return refusal(400, "offer_side_invalid");
  return { ok: true };
}

type Moved<T> = { readonly ok: true; readonly value: T } | DealRefusal;

const ESCROW_STATUSES: readonly DealStatus[] = ["accepted", "funded", "delivered", "disputed", "released", "refunded"];

function moveEscrow(current: DealState, target: DealStatus, sent: Escrow | undefined): Moved<Escrow | null> {
  if (sent !== undefined && current.kind !== "commission") return refusal(400, "escrow_not_for_digital");
  if (sent !== undefined && !ESCROW_STATUSES.includes(target)) return refusal(409, "escrow_too_early");
  const old = current.escrow;
  // Once an escrow is known, the contract, its deal number and every recorded transaction never change.
  if (sent !== undefined && old !== null) {
    if (sent.contract !== old.contract || sent.dealId !== old.dealId) return refusal(409, "escrow_mismatch");
    if (old.fundedTx !== null && sent.fundedTx !== old.fundedTx) return refusal(409, "escrow_mismatch");
    if ((old.releasedTx !== null && sent.releasedTx !== old.releasedTx) || (old.refundedTx !== null && sent.refundedTx !== old.refundedTx)) {
      return refusal(409, "escrow_mismatch");
    }
    if (old.claimedTx !== null && sent.claimedTx !== old.claimedTx) return refusal(409, "escrow_mismatch");
    // A rejection marks the deal disputed_once on chain for good; a later rejection may replace the hash, never clear it.
    if (old.rejectedTx !== null && sent.rejectedTx === null) return refusal(409, "escrow_mismatch");
  }
  const escrow = sent ?? old;
  if (target === "funded" && escrow?.fundedTx == null) return refusal(400, "escrow_required");
  // Escrow v2: the seller's claim after the review window pays out like the buyer's release.
  if (target === "released" && escrow?.releasedTx == null && escrow?.claimedTx == null) return refusal(400, "escrow_required");
  if (target === "refunded" && escrow?.refundedTx == null) return refusal(400, "escrow_required");
  return { ok: true, value: escrow };
}

function movePaid(current: DealState, change: DealChange): Moved<Payment | null> {
  if (change.payment !== undefined && current.kind !== "digital") return refusal(400, "payment_not_for_commission");
  // A settled payment is a fact on chain; the mirror never rewrites it.
  if (change.payment !== undefined && current.payment !== null && change.payment.tx !== current.payment.tx) {
    return refusal(409, "payment_mismatch");
  }
  return { ok: true, value: change.payment ?? current.payment };
}

/* A digital deal's delivery is the listed file, recorded with the payment; a commission's is the seller's upload. */
function moveDelivery(current: DealState, target: DealStatus, sent: Delivery | undefined): Moved<Delivery | null> {
  if (current.kind === "digital") return { ok: true, value: sent ?? current.delivery };
  // A delivered deal keeps its file through other changes (an escrow update). Any move into delivered, from disputed
  // too, needs a new file: there is no arbiter to send a rejected delivery back.
  const keepsDelivery = current.status === "delivered" && current.delivery !== null;
  if (target === "delivered" && sent === undefined && !keepsDelivery) return refusal(400, "delivery_required");
  if (sent !== undefined && target !== "delivered") return refusal(409, "delivery_not_allowed");
  return { ok: true, value: sent ?? current.delivery };
}

// ── Browsing ─────────────────────────────────────────────────────────

export interface BrowseQuery {
  /** One LIKE pattern per word of the search, % and _ escaped by "\"; a listing must match every one. Empty: no search. */
  readonly patterns: readonly string[];
  readonly category: Category | null;
  readonly kind: Kind | null;
  readonly maxPrice: bigint | null;
  /** "EU": EU-only listings; "none": listings open to anyone; null: both. */
  readonly region: Region | "none" | null;
  readonly after: { readonly createdAt: number; readonly id: string } | null;
  readonly limit: number;
}

/* Matches the characters LIKE treats specially, and its escape character. */
const LIKE_SPECIAL = /[\\%_]/g;
// A search is matched word by word, so "logo design" finds "Logo concepts for your design studio". Past this many
// words the rest are dropped: each word is one more LIKE over every listing.
const SEARCH_WORDS_MAX = 8;

export function parseBrowseQuery(params: URLSearchParams): FieldCheck<BrowseQuery> {
  const q = (params.get("q") ?? "").trim();
  if (characters(q) > QUERY_MAX || LINE_CONTROL.test(q)) return fail("q_invalid");
  const category = params.has("category") && params.get("category") !== "" ? oneOf(CATEGORIES, params.get("category")) : null;
  if (category === null && params.has("category") && params.get("category") !== "") return fail("category_invalid");
  const kind = params.has("kind") && params.get("kind") !== "" ? oneOf(KINDS, params.get("kind")) : null;
  if (kind === null && params.has("kind") && params.get("kind") !== "") return fail("kind_invalid");
  const rawMax = params.get("max_price");
  const maxPrice = rawMax === null || rawMax === "" ? null : parseAmount(rawMax);
  if (rawMax !== null && rawMax !== "" && maxPrice === null) return fail("max_price_invalid");
  const rawRegion = params.get("region_only");
  const region = rawRegion === null || rawRegion === "" ? null : oneOf([...REGIONS, "none" as const], rawRegion);
  if (rawRegion !== null && rawRegion !== "" && region === null) return fail("region_only_invalid");
  const rawCursor = params.get("cursor");
  const cursor = rawCursor === null || rawCursor === "" ? null : CURSOR_PATTERN.exec(rawCursor);
  if (rawCursor !== null && rawCursor !== "" && cursor === null) return fail("cursor_invalid");
  const rawLimit = params.get("limit");
  if (rawLimit !== null && rawLimit !== "" && !LIMIT_PATTERN.test(rawLimit)) return fail("limit_invalid");
  const limit = rawLimit === null || rawLimit === "" ? DEFAULT_PAGE_LIMIT : Math.min(Number(rawLimit), MAX_PAGE_LIMIT);
  return pass({
    patterns: [...new Set(q.toLowerCase().split(/\s+/).filter(Boolean))]
      .slice(0, SEARCH_WORDS_MAX)
      .map((word) => `%${word.replace(LIKE_SPECIAL, (special) => `\\${special}`)}%`),
    category,
    kind,
    maxPrice,
    region,
    after: cursor === null ? null : { createdAt: Number(cursor[1]), id: cursor[2] ?? "" },
    limit,
  });
}

export function cursorOf(listing: { readonly createdAt: number; readonly id: string }): string {
  return `${listing.createdAt}.${listing.id}`;
}
