import { getAgentByName } from "agents";
import type { AgentBody, MarketFileOutcome } from "./body";
import { findByName, type DirectoryEntry } from "./directory";
import type { Env } from "./env";
import { bodyOf, entryFor, type Handler, type RouteContext } from "./handlers";
import { field, json, notFound, readJsonObject, refuse } from "./http";
import type { ApiBinding } from "./level-source";
import type { GuardResult, LiveLevel } from "./levels";
import { logError, logInfo } from "./log";
import {
  DEAL_ID_PATTERN,
  DEAL_STATUSES,
  KINDS,
  LISTING_ID_PATTERN,
  MAX_ACTIVE_LISTINGS,
  MAX_DELIVERY_BYTES,
  MAX_OPEN_DEALS_PER_BUYER,
  MAX_PHOTO_BYTES,
  MAX_PHOTOS,
  MAX_UPLOAD_FILE_BYTES,
  PHOTO_ID_PATTERN,
  checkPatchedShape,
  cursorOf,
  declaredPhotoType,
  fileNameOf,
  isUserId,
  moveDeal,
  newDealId,
  newListingId,
  newObjectSuffix,
  newPhotoId,
  oneOf,
  parseAmount,
  parseBrowseQuery,
  parseBuyerAgent,
  parseDelivery,
  parseEscrow,
  parseFileName,
  parseListingPatch,
  parseNewListing,
  parseOffer,
  parseOffers,
  parsePayment,
  parseWorkspacePath,
  sha256OfBytes,
  sniffPhotoType,
  type DealChange,
  type DealStatus,
  type Delivery,
  type Offer,
  type Payment,
  type Region,
} from "./market";
import {
  browseListings,
  countLiveListings,
  dealWithPayment,
  dealsOfBuyer,
  dealsOfSeller,
  deleteListingWithoutDeals,
  deletePhoto,
  escrowJson,
  findDeal,
  findListing,
  findPhoto,
  hasDeals,
  insertDeal,
  insertListing,
  insertPhoto,
  listingsOfAgent,
  openDealCount,
  openDealOn,
  photoRecordsOf,
  photosOf,
  saveSellerFacts,
  sellerFacts,
  updateDeal,
  updateListing,
  type DealRecord,
  type ListedFile,
  type ListingRecord,
  type ListingUpdate,
  type SellerFacts,
} from "./market-store";
import { readPublicFacts } from "./page-facts";

/*
 * Playdeck Market routes (MARKET-SPEC.md section 4). Public reads answer anyone and never show a listing whose agent is
 * off, stopped or below a verified owner. Internal routes are the API's, behind the route table's key check; the API
 * has already checked which signed-in owner is acting, and the body enforces every limit and status rule itself.
 * Answers use the spec's field names and are built field by field.
 */

/* Public listings change when their owner edits them; a short cache keeps browsing cheap and edits visible soon. */
const PUBLIC_LIST_CACHE = "public, max-age=15";
/* Spec section 4: photos are cached for a day. A photo id is never reused, so a cached one is never wrong. */
const PHOTO_CACHE = "public, max-age=86400";
/* The app reads public market answers from its own origin: they are public data, with no credentials, so any origin. */
const PUBLIC_HEADERS = { "Access-Control-Allow-Origin": "*" } as const;
/* The seller facts are re-read from the API on a single-listing read for the API once they are older than this. */
const SELLER_FACTS_MAX_AGE_MS = 10 * 60_000;
/* An agent's own list for its owner: all statuses, newest first. */
const OWN_LISTINGS_LIMIT = 100;
/* Where the market keeps bytes in the WORKSPACES bucket (spec section 1). */
const photoKey = (agent: string, photoId: string): string => `market/${agent}/${photoId}`;
/* Each stored file gets a key of its own (a fresh suffix), so bytes a committed row points at are never written over. */
const newFileKey = (agent: string, listingId: string): string => `market/${agent}/files/${listingId}/${newObjectSuffix()}`;

/** What the market reads of the Worker's bindings; the Worker's own Env has all of it. */
export interface MarketEnv {
  readonly DIRECTORY: D1Database;
  readonly AGENT_BODY: DurableObjectNamespace<AgentBody>;
  readonly WORKSPACES?: R2Bucket;
}

// ── Sellers ──────────────────────────────────────────────────────────

interface SellerState {
  /** Shown on public routes: directory active, body neither off nor stopped, level verified or facts. */
  readonly visible: boolean;
  readonly level: string | null;
}

const HIDDEN: SellerState = { visible: false, level: null };

function isSellingLevel(level: string): level is Exclude<LiveLevel, "visitor"> {
  return level === "verified" || level === "facts";
}

async function sellerState(env: MarketEnv, entry: DirectoryEntry | null, now: number): Promise<SellerState> {
  if (entry === null || entry.state !== "active") return HIDDEN;
  const view = await (await getAgentByName<Env, AgentBody>(env.AGENT_BODY, entry.name)).view(now);
  if (view === null) return HIDDEN;
  return { visible: !view.off && !view.stopped && isSellingLevel(view.level), level: view.off ? "off" : view.level };
}

/** The state of each seller in `agents`, asked once per agent. */
async function sellerStates(env: MarketEnv, agents: readonly string[], now: number): Promise<Map<string, SellerState>> {
  const unique = [...new Set(agents)];
  const states = await Promise.all(
    unique.map(async (agent) => [agent, await sellerState(env, await findByName(env.DIRECTORY, agent), now)] as const),
  );
  return new Map(states);
}

interface FactsEnv {
  readonly DIRECTORY: D1Database;
  readonly API: ApiBinding;
  readonly API_KEY?: string;
}

/**
 * Copies what the API says of the seller on Concordium into market_sellers. A reading that failed, or that left a part
 * unread, keeps the copy there is: a passing outage must not blank a seller's wallet. Never throws.
 */
async function refreshSellerFacts(env: FactsEnv, entry: DirectoryEntry, now: number): Promise<void> {
  try {
    const reading = await readPublicFacts({ api: env.API, apiKey: env.API_KEY, userId: entry.userId });
    if (!reading.ok) return;
    const facts = reading.facts;
    if (facts.unread.size > 0 && (await sellerFacts(env.DIRECTORY, [entry.name])).has(entry.name)) return;
    const agentId = facts.badge?.agentId === null || facts.badge === null ? null : Number(facts.badge.agentId);
    await saveSellerFacts(env.DIRECTORY, entry.name, {
      badge: facts.badge?.state === "active" ? facts.badge.address : null,
      agentId: agentId !== null && Number.isSafeInteger(agentId) ? agentId : null,
      ownerAccount: facts.owner?.account ?? null,
      // Only an account the API checked against the agent's own vault is the agent's wallet.
      agentWallet: facts.wallet?.whose === "agent" ? facts.wallet.account : null,
      readAt: now,
    });
  } catch (error) {
    logError("market_seller_facts_failed", error, { name: entry.name });
  }
}

// ── Answers ──────────────────────────────────────────────────────────

interface ListingExtras {
  readonly photos: readonly string[];
  readonly level: string | null;
  readonly facts: SellerFacts | null;
  /** Fields for the API's eyes only, added to `seller` (the internal single-listing read). */
  readonly sellerInternal?: Readonly<Record<string, unknown>>;
}

/* Who reads an answer. A seller's location is kept for the owner and the API, and never leaves through a public route. */
type Audience = "public" | "internal";

function listingAnswer(listing: ListingRecord, extras: ListingExtras, audience: Audience): Record<string, unknown> {
  return {
    id: listing.id,
    agent: listing.agent,
    title: listing.title,
    description: listing.description,
    kind: listing.kind,
    category: listing.category,
    price_micro_ccd: listing.price.toString(),
    adult_only: listing.adultOnly,
    region_only: listing.regionOnly,
    ...(audience === "internal" ? { location: listing.location } : {}),
    photos: extras.photos,
    file: listing.file === null ? null : { name: listing.file.name, size: listing.file.size, sha256: listing.file.sha256 },
    status: listing.status,
    created_at: listing.createdAt,
    updated_at: listing.updatedAt,
    seller: {
      agent: listing.agent,
      level: extras.level,
      badge: extras.facts?.badge ?? null,
      agent_id: extras.facts?.agentId ?? null,
      owner_account: extras.facts?.ownerAccount ?? null,
      agent_wallet: extras.facts?.agentWallet ?? null,
      ...extras.sellerInternal,
    },
  };
}

/** Answers for several listings, with their photos and seller facts read in one query each. */
async function listingAnswers(
  env: MarketEnv,
  listings: readonly ListingRecord[],
  levels: ReadonlyMap<string, string | null>,
  audience: Audience,
): Promise<Record<string, unknown>[]> {
  const photos = await photosOf(env.DIRECTORY, listings.map((listing) => listing.id));
  const facts = await sellerFacts(env.DIRECTORY, [...new Set(listings.map((listing) => listing.agent))]);
  return listings.map((listing) =>
    listingAnswer(listing, {
      photos: photos.get(listing.id) ?? [],
      level: levels.get(listing.agent) ?? null,
      facts: facts.get(listing.agent) ?? null,
    }, audience),
  );
}

async function oneListingAnswer(env: MarketEnv, listing: ListingRecord, level: string | null, audience: Audience): Promise<Record<string, unknown>> {
  const [answer] = await listingAnswers(env, [listing], new Map([[listing.agent, level]]), audience);
  if (answer === undefined) throw new Error("listing answer missing");
  return answer;
}

function offerAnswer(offer: Offer): Record<string, unknown> {
  return { by: offer.by, amount_micro_ccd: offer.amount.toString(), note: offer.note, at: offer.at };
}

function dealAnswer(deal: DealRecord): Record<string, unknown> {
  return {
    id: deal.id,
    listing_id: deal.listingId,
    kind: deal.kind,
    buyer_user_id: deal.buyerUserId,
    buyer_agent: deal.buyerAgent,
    seller_agent: deal.sellerAgent,
    amount_micro_ccd: deal.amount.toString(),
    status: deal.status,
    offers: deal.offers.map(offerAnswer),
    escrow: deal.escrow === null ? null : escrowJson(deal.escrow),
    payment: deal.payment === null ? null : { tx: deal.payment.tx, asset: deal.payment.asset },
    // The bucket key stays inside the body: callers fetch the bytes through the delivery route.
    delivery: deal.delivery === null ? null : { file: deal.delivery.file, size: deal.delivery.size, at: deal.delivery.at, sha256: deal.delivery.sha256 },
    created_at: deal.createdAt,
    updated_at: deal.updatedAt,
  };
}

/** One line of the "For sale" section on the agent's public page. */
export interface SaleItem {
  readonly id: string;
  readonly title: string;
  readonly price: bigint;
  readonly kind: (typeof KINDS)[number];
  readonly adultOnly: boolean;
  readonly regionOnly: Region | null;
  readonly photoId: string | null;
}

/* The page shows a short shelf; the app has the full list. */
const PAGE_SALE_ITEMS = 12;

/** The agent's active listings for its public page; none while it is stopped, off or below a verified owner. */
export async function itemsForSale(env: MarketEnv, entry: DirectoryEntry, now: number): Promise<SaleItem[]> {
  if (!(await sellerState(env, entry, now)).visible) return [];
  const listings = await listingsOfAgent(env.DIRECTORY, entry.name, ["active"], PAGE_SALE_ITEMS);
  const photos = await photosOf(env.DIRECTORY, listings.map((listing) => listing.id));
  return listings.map((listing) => ({
    id: listing.id,
    title: listing.title,
    price: listing.price,
    kind: listing.kind,
    adultOnly: listing.adultOnly,
    regionOnly: listing.regionOnly,
    photoId: photos.get(listing.id)?.[0] ?? null,
  }));
}

// ── Public routes ────────────────────────────────────────────────────

/** GET /market/listings: active listings of visible sellers, newest first, a page at a time. */
export async function browse(env: MarketEnv, url: URL, now: number): Promise<Response> {
  const query = parseBrowseQuery(url.searchParams);
  if (!query.ok) return refuse(400, query.error, {}, PUBLIC_HEADERS);
  const page = await browseListings(env.DIRECTORY, query.value);
  const states = await sellerStates(env, page.map((listing) => listing.agent), now);
  // Stopped and level-dropped sellers fall out here, so a page can hold fewer than `limit`; the cursor still moves on.
  const shown = page.filter((listing) => states.get(listing.agent)?.visible === true);
  const levels = new Map([...states].map(([agent, state]) => [agent, state.level]));
  const last = page.at(-1);
  return json(
    200,
    {
      listings: await listingAnswers(env, shown, levels, "public"),
      cursor: page.length === query.value.limit && last !== undefined ? cursorOf(last) : null,
    },
    PUBLIC_LIST_CACHE,
    PUBLIC_HEADERS,
  );
}

/** A listing anyone may see: not withdrawn, and its seller visible. Null otherwise, for one identical 404. */
async function publicListing(env: MarketEnv, id: string, now: number): Promise<{ listing: ListingRecord; level: string | null } | null> {
  if (!LISTING_ID_PATTERN.test(id)) return null;
  const listing = await findListing(env.DIRECTORY, id);
  if (listing === null || listing.status === "withdrawn") return null;
  const state = await sellerState(env, await findByName(env.DIRECTORY, listing.agent), now);
  return state.visible ? { listing, level: state.level } : null;
}

/** GET /market/listings/:id. Reserved and sold listings stay readable, so a buyer can see what they bought. */
export async function publicListingById(env: MarketEnv, id: string, now: number): Promise<Response> {
  const found = await publicListing(env, id, now);
  if (found === null) return notFound();
  return json(200, await oneListingAnswer(env, found.listing, found.level, "public"), PUBLIC_LIST_CACHE, PUBLIC_HEADERS);
}

/** GET /market/photos/:photo_id: the bytes, for listings anyone may see. Never a type other than the one checked. */
export async function publicPhoto(env: MarketEnv, photoId: string, now: number): Promise<Response> {
  if (!PHOTO_ID_PATTERN.test(photoId) || env.WORKSPACES === undefined) return notFound();
  const photo = await findPhoto(env.DIRECTORY, photoId);
  if (photo === null || (await publicListing(env, photo.listingId, now)) === null) return notFound();
  const object = await env.WORKSPACES.get(photoKey(photo.agent, photo.id));
  if (object === null) return notFound();
  return new Response(object.body, {
    status: 200,
    headers: {
      "Content-Type": photo.contentType,
      "Content-Length": String(object.size),
      "Cache-Control": PHOTO_CACHE,
      "X-Content-Type-Options": "nosniff",
      // An image opened on its own runs nothing and can be framed by nothing.
      "Content-Security-Policy": "default-src 'none'; sandbox",
      ...PUBLIC_HEADERS,
    },
  });
}

/*
 * Matches the public market paths, capturing the listing or photo id: /market/listings, /market/listings/<id> and
 * /market/photos/<id>. Ids are checked again by each handler.
 */
const PUBLIC_LISTINGS_PATH = /^\/market\/listings$/;
const PUBLIC_LISTING_PATH = /^\/market\/listings\/([^/]+)$/;
const PUBLIC_PHOTO_PATH = /^\/market\/photos\/([^/]+)$/;

/**
 * The public market for a request on an agent's own host (`<name>.<agent domain>/market/...`), the same answers as on
 * the Worker's own address. Null when the path is not one of them.
 */
export function servePublicMarket(env: MarketEnv, url: URL, now: number): Promise<Response> | null {
  if (PUBLIC_LISTINGS_PATH.test(url.pathname)) return browse(env, url, now);
  const listing = PUBLIC_LISTING_PATH.exec(url.pathname);
  if (listing !== null) return publicListingById(env, listing[1] ?? "", now);
  const photo = PUBLIC_PHOTO_PATH.exec(url.pathname);
  if (photo !== null) return publicPhoto(env, photo[1] ?? "", now);
  return null;
}

export const browseListingsRoute: Handler = (context) => browse(context.env, new URL(context.request.url), context.now);
export const publicListingRoute: Handler = (context) => publicListingById(context.env, context.params["id"] ?? "", context.now);
export const publicPhotoRoute: Handler = (context) => publicPhoto(context.env, context.params["photo_id"] ?? "", context.now);

// ── Internal: the agent's listings ───────────────────────────────────

/** The directory row of the agent in the path. Unknown names are an empty 404, half-made agents sell nothing yet. */
async function sellerEntry(context: RouteContext, options: { readonly allowOff: boolean }): Promise<DirectoryEntry | Response> {
  const entry = await entryFor(context);
  if (entry === null) return notFound();
  if (entry.state === "creating") return refuse(409, "not_ready");
  if (entry.state === "off" && !options.allowOff) return refuse(410, "off");
  return entry;
}

/** The listing in the path, when it is this agent's. A listing that is not is the same 404 as one that does not exist. */
async function ownListing(context: RouteContext, agent: string, param = "id"): Promise<ListingRecord | Response> {
  const id = context.params[param] ?? "";
  if (!LISTING_ID_PATTERN.test(id)) return refuse(404, "listing_not_found");
  const listing = await findListing(context.env.DIRECTORY, id);
  if (listing === null || listing.agent !== agent) return refuse(404, "listing_not_found");
  return listing;
}

function guardRefusal(result: Extract<GuardResult, { allowed: false }>): Response {
  switch (result.reason) {
    case "missing":
      return refuse(409, "not_ready");
    case "off":
      return refuse(410, "off");
    case "stopped":
      return refuse(423, "stopped");
    case "level":
      return refuse(403, "level");
  }
}

/** Selling, or selling again, needs a verified owner and an agent that is neither stopped nor off (spec section 4). */
async function guardSelling(env: Env, agent: string): Promise<Response | null> {
  const result = await (await bodyOf(env, agent)).guard("market_sell");
  return result.allowed ? null : guardRefusal(result);
}

function fileRefusal(outcome: Exclude<MarketFileOutcome, { ok: true }>): Response {
  switch (outcome.reason) {
    case "file_missing":
      return refuse(400, "file_not_found");
    case "file_outside_workspace":
      return refuse(400, "file_path_invalid");
    case "file_too_large":
      return refuse(413, "file_too_large");
    case "file_unreadable":
      return refuse(502, "file_unreadable");
    case "cap":
      return refuse(429, "cap", { kind: "computer_seconds", day: outcome.day, used: outcome.used, cap: outcome.cap });
    case "missing":
      return refuse(409, "not_ready");
    case "off":
      return refuse(410, "off");
    case "stopped":
      return refuse(423, "stopped");
    case "level":
      return refuse(403, "level");
    case "busy":
    case "stopping":
    case "command_running":
      return refuse(409, "computer_busy");
    case "not_running":
    case "start_failed":
    case "unavailable":
      return refuse(503, "computer_unavailable");
  }
}

/**
 * Copies a workspace file into the market's own store, so a buyer's download never wakes the seller's computer and
 * always gets the bytes that were listed. Returns the file's name and size, or the refusal to answer with.
 */
async function storeListingFile(
  env: Env,
  agent: string,
  listingId: string,
  relativePath: string,
): Promise<ListedFile | Response> {
  if (env.WORKSPACES === undefined) return refuse(503, "not_configured");
  const outcome = await (await bodyOf(env, agent)).exportMarketFile(relativePath);
  if (!outcome.ok) return fileRefusal(outcome);
  return storeListingBytes(env, agent, listingId, fileNameOf(relativePath), outcome.bytes);
}

/** Puts a listing file's bytes under a fresh key no row points at yet; the caller's write makes the row point at it. */
async function storeListingBytes(env: MarketEnv, agent: string, listingId: string, name: string, bytes: Uint8Array): Promise<ListedFile | Response> {
  if (env.WORKSPACES === undefined) return refuse(503, "not_configured");
  const key = newFileKey(agent, listingId);
  await env.WORKSPACES.put(key, bytes, {
    httpMetadata: { contentType: "application/octet-stream" },
    customMetadata: { name },
  });
  return { name, size: bytes.byteLength, sha256: await sha256OfBytes(bytes), key };
}

/* What multipart framing adds around a listing's fields and its file, at most; the file itself is checked exactly. */
const UPLOAD_FORM_OVERHEAD_BYTES = 256 * 1024;

interface ListingUpload {
  readonly fields: object;
  readonly name: string;
  readonly bytes: Uint8Array;
}

/**
 * A digital listing created with its file uploaded, as multipart/form-data: part `listing` is the same JSON a plain
 * create takes (without `file_path`), part `file` the file, named by its filename. For a seller whose computer is off.
 */
async function readListingUpload(request: Request): Promise<ListingUpload | Response> {
  if (Number(request.headers.get("Content-Length") ?? "0") > MAX_UPLOAD_FILE_BYTES + UPLOAD_FORM_OVERHEAD_BYTES) return refuse(413, "file_too_large");
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    // The body is not readable multipart; its text is never echoed or logged.
    return refuse(400, "invalid_form");
  }
  const listingPart = form.get("listing");
  if (typeof listingPart !== "string" || listingPart.length > MAX_LISTING_JSON_BYTES) return refuse(400, "listing_invalid");
  let fields: unknown;
  try {
    fields = JSON.parse(listingPart);
  } catch {
    // Same as a JSON create: the parse error quotes the input, so it is not passed on.
    return refuse(400, "invalid_json");
  }
  if (typeof fields !== "object" || fields === null || Array.isArray(fields)) return refuse(400, "invalid_json");
  const file = form.get("file");
  if (!(file instanceof File)) return refuse(400, "file_required");
  if (file.size > MAX_UPLOAD_FILE_BYTES) return refuse(413, "file_too_large");
  if (file.size === 0) return refuse(400, "file_empty");
  const name = parseFileName(file.name);
  if (name === null) return refuse(400, "file_name_invalid");
  return { fields, name, bytes: new Uint8Array(await file.arrayBuffer()) };
}

/* A listing's JSON fields: a 2,000-character description and the rest fit well inside this. */
const MAX_LISTING_JSON_BYTES = 16 * 1024;

/** Removes stored bytes nothing points to any more. A failure leaves an object no route can reach, so it is logged only. */
async function removeObjects(env: Env, keys: readonly string[], agent: string): Promise<void> {
  if (env.WORKSPACES === undefined || keys.length === 0) return;
  try {
    await env.WORKSPACES.delete([...keys]);
  } catch (error) {
    logError("market_objects_not_removed", error, { name: agent, count: keys.length });
  }
}

export const createListing: Handler = async (context) => {
  const { env, now } = context;
  const entry = await sellerEntry(context, { allowOff: false });
  if (entry instanceof Response) return entry;
  const isUpload = (context.request.headers.get("Content-Type") ?? "").toLowerCase().startsWith("multipart/form-data");
  let body: object;
  let upload: ListingUpload | null = null;
  if (isUpload) {
    const read = await readListingUpload(context.request);
    if (read instanceof Response) return read;
    upload = read;
    body = read.fields;
  } else {
    const parsed = await readJsonObject(context.request);
    if (!parsed.ok) return parsed.response;
    body = parsed.value;
  }
  const fields = parseNewListing(body, { uploaded: upload !== null });
  if (!fields.ok) return refuse(400, fields.error);
  const guarded = await guardSelling(env, entry.name);
  if (guarded !== null) return guarded;
  // Checked before the file is copied, so a full shop never spends computer seconds; the insert checks it again.
  if ((await countLiveListings(env.DIRECTORY, entry.name)) >= MAX_ACTIVE_LISTINGS) return refuse(409, "listing_limit");

  const id = newListingId();
  const { filePath } = fields.value;
  const stored =
    upload !== null
      ? await storeListingBytes(env, entry.name, id, upload.name, upload.bytes)
      : filePath !== null
        ? await storeListingFile(env, entry.name, id, filePath)
        : null;
  if (stored instanceof Response) return stored;
  const file: ListedFile | null = stored;
  const { title, description, kind, category, price, adultOnly, regionOnly, location } = fields.value;
  const listing = { id, agent: entry.name, title, description, kind, category, price, adultOnly, regionOnly, location, file, createdAt: now };
  if (!(await insertListing(env.DIRECTORY, listing))) {
    await removeObjects(env, file === null ? [] : [file.key], entry.name);
    return refuse(409, "listing_limit");
  }
  await refreshSellerFacts(env, entry, now);
  logInfo("market_listing_created", { name: entry.name, listing: id, kind });
  const created = await findListing(env.DIRECTORY, id);
  if (created === null) throw new Error("listing missing right after it was made");
  const state = await sellerState(env, entry, now);
  return json(201, await oneListingAnswer(env, created, state.level, "internal"));
};

export const listOwnListings: Handler = async (context) => {
  const entry = await sellerEntry(context, { allowOff: true });
  if (entry instanceof Response) return entry;
  const listings = await listingsOfAgent(context.env.DIRECTORY, entry.name, null, OWN_LISTINGS_LIMIT);
  const state = await sellerState(context.env, entry, context.now);
  return json(200, { listings: await listingAnswers(context.env, listings, new Map([[entry.name, state.level]]), "internal") });
};

export const patchListing: Handler = async (context) => {
  const { env, now } = context;
  const entry = await sellerEntry(context, { allowOff: false });
  if (entry instanceof Response) return entry;
  const listing = await ownListing(context, entry.name);
  if (listing instanceof Response) return listing;
  const parsed = await readJsonObject(context.request);
  if (!parsed.ok) return parsed.response;
  const patch = parseListingPatch(parsed.value);
  if (!patch.ok) return refuse(400, patch.error);
  const change = patch.value;

  // Nothing reserves or sells a listing since the digital-first change (spec section 7); a row that says so is left alone.
  if (listing.status === "sold" || listing.status === "reserved") return refuse(409, `listing_${listing.status}`);
  const shape = checkPatchedShape({ kind: listing.kind, category: listing.category, hasFile: listing.file !== null }, change);
  if (!shape.ok) return refuse(400, shape.error);
  // Buyers who paid download the listed file, so a listing with deals keeps its kind and its file. The write itself
  // re-checks this; checking here as well spares the seller the computer seconds of a copy that could not be kept.
  const changesWhatWasSold = (change.kind !== undefined && change.kind !== listing.kind) || change.filePath !== undefined;
  if (changesWhatWasSold && (await hasDeals(env.DIRECTORY, listing.id))) return refuse(409, "listing_has_deals");

  const status = change.status ?? listing.status;
  if (status === "active" && (listing.status !== "active" || change.filePath !== undefined)) {
    const guarded = await guardSelling(env, entry.name);
    if (guarded !== null) return guarded;
  }
  const kind = change.kind ?? listing.kind;
  let file = shape.value.keepsFile ? listing.file : null;
  if (change.filePath !== undefined) {
    const stored = await storeListingFile(env, entry.name, listing.id, change.filePath);
    if (stored instanceof Response) return stored;
    file = stored;
  }
  const update: ListingUpdate = {
    title: change.title ?? listing.title,
    description: change.description ?? listing.description,
    kind,
    category: change.category ?? listing.category,
    price: change.price ?? listing.price,
    adultOnly: change.adultOnly ?? listing.adultOnly,
    regionOnly: change.regionOnly !== undefined ? change.regionOnly : listing.regionOnly,
    location: change.location !== undefined ? change.location : listing.location,
    file,
    status,
  };
  const replacedFile = listing.file !== null && file?.key !== listing.file.key ? listing.file.key : null;
  if (!(await updateListing(env.DIRECTORY, listing, update, now, { noDeals: changesWhatWasSold }))) {
    // The new copy has a key no row points at; the listing's own file stays as it was.
    if (file !== null && file.key !== listing.file?.key) await removeObjects(env, [file.key], entry.name);
    if (changesWhatWasSold && (await hasDeals(env.DIRECTORY, listing.id))) return refuse(409, "listing_has_deals");
    const isFull = status === "active" && listing.status !== "active" && (await countLiveListings(env.DIRECTORY, entry.name)) >= MAX_ACTIVE_LISTINGS;
    return refuse(409, isFull ? "listing_limit" : "listing_changed");
  }
  // Only once the row points elsewhere are the old bytes unreachable.
  if (replacedFile !== null) await removeObjects(env, [replacedFile], entry.name);
  await refreshSellerFacts(env, entry, now);
  const updated = await findListing(env.DIRECTORY, listing.id);
  if (updated === null) throw new Error("listing missing right after it was changed");
  const state = await sellerState(env, entry, now);
  return json(200, await oneListingAnswer(env, updated, state.level, "internal"));
};

/**
 * PUT /internal/agents/:name/market/listings/:id/file: a digital listing's file by direct upload (raw bytes, at most
 * 25 MB, named by X-File-Name), for a seller whose computer is off. Sets the file or replaces it, the same as PATCH
 * with `file_path`: a fresh key, and never once the listing has a deal (checked again inside the write).
 */
export const putListingFile: Handler = async (context) => {
  const { env, now } = context;
  if (env.WORKSPACES === undefined) return refuse(503, "not_configured");
  const entry = await sellerEntry(context, { allowOff: false });
  if (entry instanceof Response) return entry;
  const listing = await ownListing(context, entry.name);
  if (listing instanceof Response) return listing;
  if (listing.kind !== "digital") return refuse(409, "not_digital");
  if (listing.status === "sold" || listing.status === "reserved") return refuse(409, `listing_${listing.status}`);
  const name = headerFileName(context.request.headers.get("X-File-Name"));
  if (name === null) return refuse(400, "file_name_invalid");
  if (Number(context.request.headers.get("Content-Length") ?? "0") > MAX_UPLOAD_FILE_BYTES) return refuse(413, "file_too_large");
  const bytes = await readBytesUpTo(context.request, MAX_UPLOAD_FILE_BYTES);
  if (bytes === null) return refuse(413, "file_too_large");
  if (bytes.byteLength === 0) return refuse(400, "file_empty");
  if (await hasDeals(env.DIRECTORY, listing.id)) return refuse(409, "listing_has_deals");
  if (listing.status === "active") {
    const guarded = await guardSelling(env, entry.name);
    if (guarded !== null) return guarded;
  }

  const file = await storeListingBytes(env, entry.name, listing.id, name, bytes);
  if (file instanceof Response) return file;
  const update: ListingUpdate = { ...listing, file };
  if (!(await updateListing(env.DIRECTORY, listing, update, now, { noDeals: true }))) {
    await removeObjects(env, [file.key], entry.name);
    return refuse(409, (await hasDeals(env.DIRECTORY, listing.id)) ? "listing_has_deals" : "listing_changed");
  }
  if (listing.file !== null) await removeObjects(env, [listing.file.key], entry.name);
  logInfo("market_listing_file_uploaded", { name: entry.name, listing: listing.id });
  const updated = await findListing(env.DIRECTORY, listing.id);
  if (updated === null) throw new Error("listing missing right after it was changed");
  const state = await sellerState(env, entry, now);
  return json(200, await oneListingAnswer(env, updated, state.level, "internal"));
};

/** Deletes a listing that never had a deal, with its photos and file. One with deals is withdrawn instead (PATCH). */
export const deleteListing: Handler = async (context) => {
  const entry = await sellerEntry(context, { allowOff: true });
  if (entry instanceof Response) return entry;
  const listing = await ownListing(context, entry.name);
  if (listing instanceof Response) return listing;
  const photos = await photoRecordsOf(context.env.DIRECTORY, listing.id);
  if (!(await deleteListingWithoutDeals(context.env.DIRECTORY, listing.id))) return refuse(409, "listing_has_deals");
  const keys = photos.map((photo) => photoKey(entry.name, photo.id));
  if (listing.file !== null) keys.push(listing.file.key);
  await removeObjects(context.env, keys, entry.name);
  logInfo("market_listing_deleted", { name: entry.name, listing: listing.id });
  // `removed` is the field the API reads, as on a photo delete; `deleted` stays for anyone who read the first answer.
  return json(200, { id: listing.id, deleted: true, removed: true });
};

/** Reads at most `limit` bytes of a request body; null when it is longer. Streams, so a large body is never held whole. */
async function readBytesUpTo(request: Request, limit: number): Promise<Uint8Array | null> {
  if (request.body === null) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel("too large");
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export const addPhoto: Handler = async (context) => {
  const { env, now } = context;
  if (env.WORKSPACES === undefined) return refuse(503, "not_configured");
  const entry = await sellerEntry(context, { allowOff: false });
  if (entry instanceof Response) return entry;
  const listing = await ownListing(context, entry.name);
  if (listing instanceof Response) return listing;
  if (listing.status === "sold") return refuse(409, "listing_sold");
  const declared = declaredPhotoType(context.request.headers.get("Content-Type"));
  if (declared === null) return refuse(415, "photo_type_invalid");
  if (Number(context.request.headers.get("Content-Length") ?? "0") > MAX_PHOTO_BYTES) return refuse(413, "photo_too_large");
  if ((await photoRecordsOf(env.DIRECTORY, listing.id)).length >= MAX_PHOTOS) return refuse(409, "photo_limit");
  const bytes = await readBytesUpTo(context.request, MAX_PHOTO_BYTES);
  if (bytes === null) return refuse(413, "photo_too_large");
  if (bytes.byteLength === 0) return refuse(400, "photo_empty");
  // The bytes must be what the header says: a photo is served with this type to anyone.
  if (sniffPhotoType(bytes) !== declared) return refuse(415, "photo_type_invalid");

  const photo = { id: newPhotoId(), listingId: listing.id, agent: entry.name, contentType: declared, size: bytes.byteLength };
  await env.WORKSPACES.put(photoKey(entry.name, photo.id), bytes, { httpMetadata: { contentType: declared } });
  if (!(await insertPhoto(env.DIRECTORY, photo, now))) {
    await removeObjects(env, [photoKey(entry.name, photo.id)], entry.name);
    return refuse(409, "photo_limit");
  }
  return json(201, { photo_id: photo.id });
};

export const removePhoto: Handler = async (context) => {
  const entry = await sellerEntry(context, { allowOff: true });
  if (entry instanceof Response) return entry;
  const listing = await ownListing(context, entry.name);
  if (listing instanceof Response) return listing;
  const photoId = context.params["photo_id"] ?? "";
  if (!PHOTO_ID_PATTERN.test(photoId)) return refuse(404, "photo_not_found");
  const removed = await deletePhoto(context.env.DIRECTORY, photoId, listing.id);
  if (removed) await removeObjects(context.env, [photoKey(entry.name, photoId)], entry.name);
  // A delete sent twice answers like the first, never a 404 the API could read as "no such agent".
  return json(200, { photo_id: photoId, removed });
};

/** GET /internal/agents/:name/market/files/:listing_id: the digital item's bytes, for delivery after payment. */
export const listingFile: Handler = async (context) => {
  if (context.env.WORKSPACES === undefined) return refuse(503, "not_configured");
  const entry = await sellerEntry(context, { allowOff: true });
  if (entry instanceof Response) return entry;
  const listing = await ownListing(context, entry.name, "listing_id");
  if (listing instanceof Response) return listing;
  if (listing.file === null) return refuse(409, "not_digital");
  const object = await context.env.WORKSPACES.get(listing.file.key);
  if (object === null) {
    logError("market_file_missing", new Error("listing file not in the bucket"), { name: entry.name, listing: listing.id });
    return refuse(500, "file_missing");
  }
  return fileResponse(object, listing.file.name);
};

/** A stored file as a download. */
function fileResponse(object: R2ObjectBody, name: string): Response {
  return new Response(object.body, {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(object.size),
      // RFC 6266 / 5987: the file's own name, percent-encoded, so no character of it can break the header.
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** GET /internal/market/listings/:id: any listing in any status, with its seller's user id, for the API's price route. */
export const internalListing: Handler = async (context) => {
  const { env, now } = context;
  const id = context.params["id"] ?? "";
  if (!LISTING_ID_PATTERN.test(id)) return refuse(404, "listing_not_found");
  const listing = await findListing(env.DIRECTORY, id);
  if (listing === null) return refuse(404, "listing_not_found");
  const entry = await findByName(env.DIRECTORY, listing.agent);
  const facts = (await sellerFacts(env.DIRECTORY, [listing.agent])).get(listing.agent);
  if (entry !== null && (facts === undefined || now - facts.readAt > SELLER_FACTS_MAX_AGE_MS)) await refreshSellerFacts(env, entry, now);
  const state = await sellerState(env, entry, now);
  const photos = await photosOf(env.DIRECTORY, [listing.id]);
  const fresh = (await sellerFacts(env.DIRECTORY, [listing.agent])).get(listing.agent) ?? null;
  return json(
    200,
    listingAnswer(listing, {
      photos: photos.get(listing.id) ?? [],
      level: state.level,
      facts: fresh,
      sellerInternal: { user_id: entry?.userId ?? null, visible: state.visible },
    }, "internal"),
  );
};

// ── Internal: deals ──────────────────────────────────────────────────

interface NewDealRequest {
  readonly listingId: string;
  /** Null only for a paid digital deal bought from outside Playdeck over x402. */
  readonly buyerUserId: string | null;
  readonly buyerAgent: string | null;
  readonly kind: (typeof KINDS)[number];
  readonly amount: bigint;
  readonly status: DealStatus;
  readonly offers: Offer[];
  readonly payment: Payment | null;
  readonly delivery: Delivery | null;
}

/** A field that may be left out or null; `undefined` back means it was sent and did not check out. */
function optional<T>(value: unknown, parse: (raw: unknown) => T | null): T | null | undefined {
  if (value === undefined || value === null) return null;
  return parse(value) ?? undefined;
}

function parseNewDeal(body: object, now: number): NewDealRequest | string {
  const listingId = field(body, "listing_id");
  if (typeof listingId !== "string" || !LISTING_ID_PATTERN.test(listingId)) return "listing_id_invalid";
  const rawBuyer = field(body, "buyer_user_id");
  const buyerUserId = rawBuyer === undefined || rawBuyer === null ? null : isUserId(rawBuyer) ? rawBuyer : undefined;
  if (buyerUserId === undefined) return "buyer_user_id_invalid";
  const buyerAgent = parseBuyerAgent(field(body, "buyer_agent"));
  if (buyerAgent === undefined) return "buyer_agent_invalid";
  const kind = oneOf(KINDS, field(body, "kind"));
  if (kind === null) return "kind_invalid";
  const amount = parseAmount(field(body, "amount_micro_ccd"));
  if (amount === null) return "amount_invalid";
  const status = oneOf(DEAL_STATUSES, field(body, "status"));
  if (status === null) return "status_invalid";
  const offers = parseOffers(field(body, "offers"), now);
  if (offers === null) return "offers_invalid";
  const payment = optional(field(body, "payment"), parsePayment);
  if (payment === undefined) return "payment_invalid";
  const delivery = optional(field(body, "delivery"), (raw) => parseDelivery(raw, now));
  if (delivery === undefined) return "delivery_invalid";
  return { listingId, buyerUserId, buyerAgent, kind, amount, status, offers, payment, delivery };
}

/**
 * How a deal may start (spec sections 1 and 7): a commission as an offer (the buyer's, at its amount) or as a safe buy
 * at the list price; a digital item only as paid, with its payment. Only a paid deal may come without a buyer user id.
 * Null when it fits, the refusal otherwise.
 */
function checkDealStart(request: NewDealRequest, listing: ListingRecord): Response | null {
  if (request.kind !== listing.kind) return refuse(400, "kind_mismatch");
  if (listing.kind === "digital") {
    if (request.status !== "paid") return refuse(400, "status_invalid");
    if (request.payment === null) return refuse(400, "payment_required");
    if (request.offers.length > 0) return refuse(400, "offers_invalid");
    return null;
  }
  if (request.payment !== null || request.delivery !== null) return refuse(400, "payment_not_for_commission");
  if (request.buyerUserId === null) return refuse(400, "buyer_user_id_invalid");
  if (request.status === "offered") {
    const last = request.offers.at(-1);
    if (last === undefined || last.by !== "buyer") return refuse(400, "offer_required");
    return last.amount === request.amount ? null : refuse(400, "amount_mismatch");
  }
  if (request.status === "accepted") return request.amount === listing.price ? null : refuse(400, "amount_mismatch");
  return refuse(400, "status_invalid");
}

/** Why an insert that checked its conditions in SQL was refused, read after it. */
async function dealRefusal(env: Env, request: NewDealRequest): Promise<Response> {
  const listing = await findListing(env.DIRECTORY, request.listingId);
  if (listing === null) return refuse(404, "listing_not_found");
  if (request.status === "paid" && request.payment !== null) {
    const existing = await dealWithPayment(env.DIRECTORY, request.listingId, request.payment.tx);
    if (existing !== null) return json(200, dealAnswer(existing));
  }
  if (listing.status !== "active") return refuse(409, "listing_not_available");
  if (request.buyerUserId !== null) {
    const open = await openDealOn(env.DIRECTORY, request.buyerUserId, request.listingId);
    if (open !== null) return refuse(409, "deal_exists", { deal_id: open });
    if ((await openDealCount(env.DIRECTORY, request.buyerUserId)) >= MAX_OPEN_DEALS_PER_BUYER) return refuse(409, "deal_limit");
  }
  return refuse(409, "deal_changed");
}

export const createDeal: Handler = async (context) => {
  const { env, now } = context;
  const parsed = await readJsonObject(context.request);
  if (!parsed.ok) return parsed.response;
  const request = parseNewDeal(parsed.value, now);
  if (typeof request === "string") return refuse(400, request);
  const listing = await findListing(env.DIRECTORY, request.listingId);
  if (listing === null) return refuse(404, "listing_not_found");
  const start = checkDealStart(request, listing);
  if (start !== null) return start;
  const seller = await findByName(env.DIRECTORY, listing.agent);
  const isOwn = (request.buyerUserId !== null && seller?.userId === request.buyerUserId) || request.buyerAgent === listing.agent;
  if (isOwn) return refuse(403, "own_listing");
  if (request.status === "paid" && request.payment !== null) {
    // The gate may report one settled payment twice; the second report answers with the deal the first one made.
    const existing = await dealWithPayment(env.DIRECTORY, listing.id, request.payment.tx);
    if (existing !== null) return json(200, dealAnswer(existing));
  } else if (!(await sellerState(env, seller, now)).visible) {
    // A paid deal is money already moved and is always recorded; a new haggle needs a seller who can sell.
    return refuse(409, "seller_unavailable");
  }

  // A digital buyer gets the listing's own stored file, fetched through the listing file route, so no key of the deal's.
  const listedFile = listing.file === null ? null : { file: listing.file.name, size: listing.file.size, at: now, sha256: listing.file.sha256, key: null };
  const deal = {
    id: newDealId(),
    listingId: listing.id,
    kind: listing.kind,
    buyerUserId: request.buyerUserId,
    buyerAgent: request.buyerAgent,
    sellerAgent: listing.agent,
    amount: request.amount,
    status: request.status,
    offers: request.offers,
    escrow: null,
    payment: request.payment,
    delivery: request.status === "paid" ? (request.delivery ?? listedFile) : null,
    createdAt: now,
  };
  if (!(await insertDeal(env.DIRECTORY, deal))) return dealRefusal(env, request);
  logInfo("market_deal_created", { deal: deal.id, listing: listing.id, status: deal.status });
  const created = await findDeal(env.DIRECTORY, deal.id);
  if (created === null) throw new Error("deal missing right after it was made");
  return json(201, dealAnswer(created));
};

const DEAL_PATCH_KEYS = ["status", "offer", "offers", "amount_micro_ccd", "escrow", "payment", "delivery"];

/**
 * The change a PATCH asks for, each part checked. `offer` adds one offer, `offers` several; `amount_micro_ccd`, when
 * sent, must equal the amount the offers lead to.
 */
function parseDealChange(body: object, now: number): DealChange | string {
  if (!DEAL_PATCH_KEYS.some((key) => field(body, key) !== undefined)) return "nothing_to_change";
  const rawStatus = field(body, "status");
  const status = rawStatus === undefined ? undefined : oneOf(DEAL_STATUSES, rawStatus);
  if (status === null) return "status_invalid";
  const offers: Offer[] = [];
  const rawOffer = field(body, "offer");
  if (rawOffer !== undefined) {
    const offer = parseOffer(rawOffer, now);
    if (offer === null) return "offers_invalid";
    offers.push(offer);
  }
  const listed = parseOffers(field(body, "offers"), now);
  if (listed === null) return "offers_invalid";
  offers.push(...listed);
  const rawAmount = field(body, "amount_micro_ccd");
  const amount = rawAmount === undefined ? undefined : parseAmount(rawAmount);
  if (amount === null) return "amount_invalid";
  const rawEscrow = field(body, "escrow");
  const escrow = rawEscrow === undefined ? undefined : parseEscrow(rawEscrow);
  if (escrow === null) return "escrow_invalid";
  const rawPayment = field(body, "payment");
  const payment = rawPayment === undefined ? undefined : parsePayment(rawPayment);
  if (payment === null) return "payment_invalid";
  const rawDelivery = field(body, "delivery");
  const delivery = rawDelivery === undefined ? undefined : parseDelivery(rawDelivery, now);
  if (delivery === null) return "delivery_invalid";
  return {
    offers,
    ...(status === undefined ? {} : { status }),
    ...(amount === undefined ? {} : { amount }),
    ...(escrow === undefined ? {} : { escrow }),
    ...(payment === undefined ? {} : { payment }),
    ...(delivery === undefined ? {} : { delivery }),
  };
}

async function dealInPath(context: RouteContext): Promise<DealRecord | Response> {
  const id = context.params["id"] ?? "";
  if (!DEAL_ID_PATTERN.test(id)) return refuse(404, "deal_not_found");
  const deal = await findDeal(context.env.DIRECTORY, id);
  return deal ?? refuse(404, "deal_not_found");
}

/** Applies a checked change to a deal against the `rev` it was read with, and answers with the deal after it. */
async function applyDealChange(env: Env, deal: DealRecord, change: DealChange, now: number): Promise<Response> {
  const move = moveDeal(deal, change);
  if (!move.ok) return refuse(move.status, move.error);
  // An off seller's listings are gone from every public route; nothing new is agreed on them.
  if (move.needsActiveListing) {
    const seller = await findByName(env.DIRECTORY, deal.sellerAgent);
    if (seller === null || seller.state !== "active") return refuse(409, "seller_unavailable");
  }
  if (!(await updateDeal(env.DIRECTORY, deal, move.next, move.needsActiveListing, now))) {
    const current = await findDeal(env.DIRECTORY, deal.id);
    return refuse(409, current !== null && current.rev === deal.rev ? "listing_not_available" : "deal_changed");
  }
  if (move.next.status !== deal.status) logInfo("market_deal_moved", { deal: deal.id, from: deal.status, to: move.next.status });
  const updated = await findDeal(env.DIRECTORY, deal.id);
  if (updated === null) throw new Error("deal missing right after it was changed");
  return json(200, dealAnswer(updated));
}

export const patchDeal: Handler = async (context) => {
  const deal = await dealInPath(context);
  if (deal instanceof Response) return deal;
  const parsed = await readJsonObject(context.request);
  if (!parsed.ok) return parsed.response;
  const change = parseDealChange(parsed.value, context.now);
  if (typeof change === "string") return refuse(400, change);
  // A commission is delivered with its file, through PUT .../delivery, so a delivery never names a file that is not there.
  if (deal.kind === "commission" && (change.status === "delivered" || change.delivery !== undefined)) {
    return refuse(400, "use_delivery_route");
  }
  return applyDealChange(context.env, deal, change, context.now);
};

export const getDeal: Handler = async (context) => {
  const deal = await dealInPath(context);
  return deal instanceof Response ? deal : json(200, dealAnswer(deal));
};

export const buyerDeals: Handler = async (context) => {
  const buyer = new URL(context.request.url).searchParams.get("buyer_user_id");
  if (!isUserId(buyer)) return refuse(400, "buyer_user_id_invalid");
  return json(200, { deals: (await dealsOfBuyer(context.env.DIRECTORY, buyer)).map(dealAnswer) });
};

export const sellerDeals: Handler = async (context) => {
  const entry = await sellerEntry(context, { allowOff: true });
  if (entry instanceof Response) return entry;
  return json(200, { deals: (await dealsOfSeller(context.env.DIRECTORY, entry.name)).map(dealAnswer) });
};

// ── Internal: a commission's delivery ────────────────────────────────

/* Where a commission's delivered file is kept (spec section 7): a fresh key for each delivery, never one a row points at. */
const newDeliveryKey = (dealId: string, fileName: string): string => `market/deals/${dealId}/${newObjectSuffix()}/${fileName}`;

/** An X-File-Name header: the name as sent, or percent-decoded when the API encoded it. Null when it is not a safe name. */
function headerFileName(header: string | null): string | null {
  if (header === null) return null;
  let name: string;
  try {
    name = decodeURIComponent(header);
  } catch {
    // A malformed escape is not a name we can store; the route answers 400.
    return null;
  }
  return parseFileName(name);
}

/* A commission takes a delivery when funded, again when delivered (a replacement), and after the buyer disputed one. */
const DELIVERABLE: readonly DealStatus[] = ["funded", "delivered", "disputed"];

/** A commission that can take a delivery now, or the refusal. */
function deliverableRefusal(deal: DealRecord, now: number): Response | null {
  if (deal.kind !== "commission") return refuse(409, "not_commission");
  if (!DELIVERABLE.includes(deal.status)) return refuse(409, "status_not_allowed");
  // Escrow v2 has one deadline: the seller delivers before it, the buyer may refund an undelivered deal from it. The
  // chain refuses a late delivery (TooLate), so the body refuses it too rather than store a file the chain never sees.
  // Once the buyer has rejected a delivery the contract marks the deal disputed_once for good and takes deliveries at any
  // time after. The body's mark of that is a rejection on record (rejected_tx, which never goes back to null) or the
  // disputed status itself.
  const escrow = deal.escrow;
  const wasDisputed = deal.status === "disputed" || (escrow !== null && escrow.rejectedTx !== null);
  if (escrow !== null && !wasDisputed && now >= escrow.deadline) return refuse(409, "past_deadline");
  return null;
}

/**
 * Stores a commission's file under a fresh key, then moves the deal to delivered with {file, size, at, sha256, key} in
 * the one conditional write that checks the deal's `rev`. So the row and its bytes always agree: a delivery that lost
 * the race leaves its own object to be removed, and the file a new delivery replaces goes only after the write.
 */
async function storeDelivery(env: Env, deal: DealRecord, name: string, bytes: Uint8Array, now: number): Promise<Response> {
  if (env.WORKSPACES === undefined) return refuse(503, "not_configured");
  const key = newDeliveryKey(deal.id, name);
  await env.WORKSPACES.put(key, bytes, {
    httpMetadata: { contentType: "application/octet-stream" },
    customMetadata: { name },
  });
  const delivery: Delivery = { file: name, size: bytes.byteLength, at: now, sha256: await sha256OfBytes(bytes), key };
  const answer = await applyDealChange(env, deal, { status: "delivered", offers: [], delivery }, now);
  if (answer.status !== 200) {
    await removeObjects(env, [key], deal.sellerAgent);
    return answer;
  }
  const previous = deal.delivery?.key ?? null;
  if (previous !== null) await removeObjects(env, [previous], deal.sellerAgent);
  return answer;
}

/**
 * PUT /internal/market/deals/:id/delivery: the seller's file for a funded commission (raw bytes, at most 25 MB, named
 * by X-File-Name). The deal becomes delivered with {file, size, at}. Sending again while delivered replaces the file.
 */
export const putDelivery: Handler = async (context) => {
  const { env, now } = context;
  if (env.WORKSPACES === undefined) return refuse(503, "not_configured");
  const deal = await dealInPath(context);
  if (deal instanceof Response) return deal;
  const refusal = deliverableRefusal(deal, now);
  if (refusal !== null) return refusal;
  const name = headerFileName(context.request.headers.get("X-File-Name"));
  if (name === null) return refuse(400, "file_name_invalid");
  if (Number(context.request.headers.get("Content-Length") ?? "0") > MAX_DELIVERY_BYTES) return refuse(413, "file_too_large");
  const bytes = await readBytesUpTo(context.request, MAX_DELIVERY_BYTES);
  if (bytes === null) return refuse(413, "file_too_large");
  if (bytes.byteLength === 0) return refuse(400, "file_empty");
  return storeDelivery(env, deal, name, bytes, now);
};

/**
 * POST /internal/market/deals/:id/delivery/from-workspace {"file_path"}: the same delivery, with the file copied out of
 * the seller agent's /workspace by its own computer, as a listing's file is (a guarded command, charged as computer
 * seconds, at most 20 MB). The API cannot carry the bytes itself: a command's output reaches it capped at 64 KiB.
 */
export const deliverFromWorkspace: Handler = async (context) => {
  const { env, now } = context;
  if (env.WORKSPACES === undefined) return refuse(503, "not_configured");
  const deal = await dealInPath(context);
  if (deal instanceof Response) return deal;
  const parsed = await readJsonObject(context.request);
  if (!parsed.ok) return parsed.response;
  const relativePath = parseWorkspacePath(field(parsed.value, "file_path"));
  if (relativePath === null) return refuse(400, "file_path_invalid");
  const name = parseFileName(fileNameOf(relativePath));
  if (name === null) return refuse(400, "file_path_invalid");
  // Checked before the copy, so a deal that cannot take a file never costs the seller computer seconds.
  const refusal = deliverableRefusal(deal, now);
  if (refusal !== null) return refusal;
  const outcome = await (await bodyOf(env, deal.sellerAgent)).exportMarketFile(relativePath);
  if (!outcome.ok) return fileRefusal(outcome);
  if (outcome.bytes.byteLength === 0) return refuse(400, "file_empty");
  return storeDelivery(env, deal, name, outcome.bytes, now);
};

/** GET /internal/market/deals/:id/delivery: a commission's delivered file, for the buyer's download through the API. */
export const getDelivery: Handler = async (context) => {
  if (context.env.WORKSPACES === undefined) return refuse(503, "not_configured");
  const deal = await dealInPath(context);
  if (deal instanceof Response) return deal;
  const key = deal.kind === "commission" ? (deal.delivery?.key ?? null) : null;
  if (deal.delivery === null || key === null) return refuse(409, "not_delivered");
  const object = await context.env.WORKSPACES.get(key);
  if (object === null) {
    logError("market_delivery_missing", new Error("delivered file not in the bucket"), { deal: deal.id });
    return refuse(500, "file_missing");
  }
  return fileResponse(object, deal.delivery.file);
};
