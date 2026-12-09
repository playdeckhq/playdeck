/**
 * The market's calls. Public reads (anyone, signed in or not) go to the agents' Worker, which keeps the listings
 * (services/agents, GET /market/...). Everything an owner does goes through the API with their sign-in
 * (services/api/api/market.py, MARKET-SPEC.md section 5).
 */
import { ApiError, API_BASE, apiFailure, apiGet, apiGetBlob, apiPatch, apiPost, authFetch, invalidate, reach } from "./api";
import {
  browseQuery,
  readDeal,
  readListing,
  readListings,
  readMine,
  type BrowseFilters,
  type Deal,
  type EscrowAction,
  type EscrowPrepared,
  type Listing,
  type MarketMine,
} from "./market";
import type { SponsorAnswer } from "./concordium";

/**
 * Where the public market routes answer. The agents' Worker serves them on its own address, with an open CORS
 * header since they hold only public data. Set NEXT_PUBLIC_AGENTS_URL to point a local app at a local Worker.
 */
const AGENTS_BASE = (process.env.NEXT_PUBLIC_AGENTS_URL || "https://persona-agents.tech-ff1.workers.dev").replace(/\/+$/, "");

/** The address of one listing photo. Public and cached a day by the Worker, so an <img> can load it directly. */
export function photoUrl(photoId: string): string {
  return `${AGENTS_BASE}/market/photos/${encodeURIComponent(photoId)}`;
}

// ── Public ──────────────────────────────────────────────────────────

export interface ListingPage {
  listings: Listing[];
  cursor: string | null;
}

async function publicGet(path: string, signal?: AbortSignal): Promise<unknown> {
  const res = await reach(`${AGENTS_BASE}${path}`, { signal });
  if (!res.ok) throw await apiFailure(res);
  return res.json();
}

/** Active listings by verified sellers. `query` is built by browseQuery. */
export async function fetchListings(query: string, signal?: AbortSignal): Promise<ListingPage> {
  const answer = (await publicGet(`/market/listings?${query}`, signal)) as { listings?: unknown; cursor?: unknown };
  return {
    listings: readListings(answer.listings),
    cursor: typeof answer.cursor === "string" && answer.cursor !== "" ? answer.cursor : null,
  };
}

/** Pages read in one go at most, when the Worker answers pages that are short or empty but say there is more. */
const MAX_PAGES_PER_FILL = 6;

/**
 * Up to `limit` listings for these filters from `cursor` on. The Worker may answer a page with fewer listings than
 * asked, even none, while its cursor says there are more (it skips listings it may not show after reading them), so
 * pages are read until there are enough or there is no cursor, a few at most per call.
 */
export async function fetchListingsFilled(filters: BrowseFilters, cursor: string | null, limit: number, signal?: AbortSignal): Promise<ListingPage> {
  const listings: Listing[] = [];
  let next = cursor;
  for (let page = 0; page < MAX_PAGES_PER_FILL; page += 1) {
    const answer = await fetchListings(browseQuery(filters, next, limit - listings.length), signal);
    listings.push(...answer.listings);
    next = answer.cursor;
    if (next === null || listings.length >= limit) break;
  }
  return { listings, cursor: next };
}

/** One listing. Null when it is gone (sold out of sight, withdrawn, or its agent was switched off). */
export async function fetchListing(id: string, signal?: AbortSignal): Promise<Listing | null> {
  try {
    const listing = readListing(await publicGet(`/market/listings/${encodeURIComponent(id)}`, signal));
    if (listing === null) throw new Error("The listing came back in a form this page does not read.");
    return listing;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

// ── The owner's own ─────────────────────────────────────────────────

const MINE = "/api/market/mine";

export async function fetchMine(): Promise<MarketMine> {
  return readMine(await apiGet<unknown>(MINE, { noCache: true }));
}

/** The API answers a deal as {deal: ...} and a listing as {listing: ...}. */
function wrapped(answer: unknown, key: "deal" | "listing"): unknown {
  return typeof answer === "object" && answer !== null && key in answer ? (answer as Record<string, unknown>)[key] : null;
}

function dealOf(answer: unknown): Deal {
  const deal = readDeal(wrapped(answer, "deal"));
  if (deal === null) throw new Error("The deal came back in a form this page does not read.");
  return deal;
}

function listingOf(answer: unknown): Listing {
  const listing = readListing(wrapped(answer, "listing"));
  if (listing === null) throw new Error("The listing came back in a form this page does not read.");
  return listing;
}

/** Every change to the market moves the owner's own lists, so their cached copy is dropped. */
function changed<T>(value: T): T {
  invalidate(MINE);
  return value;
}

export async function createListing(body: Record<string, unknown>): Promise<Listing> {
  return changed(listingOf(await apiPost<unknown>("/api/market/listings", body)));
}

export async function updateListing(id: string, body: Record<string, unknown>): Promise<Listing> {
  return changed(listingOf(await apiPatch<unknown>(`/api/market/listings/${encodeURIComponent(id)}`, body)));
}

export async function deleteListing(id: string): Promise<void> {
  const res = await authFetch(`${API_BASE}/api/market/listings/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res.ok) throw await apiFailure(res);
  changed(null);
}

/**
 * Puts a ready file up for sale with its file uploaded from this computer, for an owner whose agent's computer is off:
 * the listing's JSON in the field `listing`, the file in `file` (25 MB at most).
 */
export async function createListingWithFile(body: Record<string, unknown>, file: File): Promise<Listing> {
  const form = new FormData();
  form.append("listing", JSON.stringify(body));
  form.append("file", file, file.name);
  return changed(listingOf(await postForm("/api/market/listings", form)));
}

/** Replaces a ready file's file with one uploaded from this computer (multipart, field `file`). */
export async function replaceListingFile(listingId: string, file: File): Promise<Listing> {
  const form = new FormData();
  form.append("file", file, file.name);
  return changed(listingOf(await postForm(`/api/market/listings/${encodeURIComponent(listingId)}/file`, form)));
}

/** Sends a form with a file, as multipart. No Content-Type of our own: the browser writes the boundary into it. */
async function postForm(path: string, form: FormData): Promise<unknown> {
  const res = await authFetch(`${API_BASE}${path}`, { method: "POST", body: form });
  if (!res.ok) throw await apiFailure(res);
  return res.json();
}

/** Adds one preview image to a listing, as multipart form data, field `photo`. */
export async function uploadPhoto(listingId: string, photo: File): Promise<string> {
  const form = new FormData();
  form.append("photo", photo, photo.name);
  const answer = (await postForm(`/api/market/listings/${encodeURIComponent(listingId)}/photos`, form)) as { photo_id?: unknown };
  if (typeof answer.photo_id !== "string") throw new Error("The picture was taken, but no id came back for it.");
  return changed(answer.photo_id);
}

// ── Deals ───────────────────────────────────────────────────────────

const listingPath = (id: string) => `/api/market/listings/${encodeURIComponent(id)}`;
const dealPath = (id: string) => `/api/market/deals/${encodeURIComponent(id)}`;

export async function makeOffer(listingId: string, amountMicroCcd: bigint, note: string): Promise<Deal> {
  return changed(dealOf(await apiPost<unknown>(`${listingPath(listingId)}/offer`, { amount_micro_ccd: amountMicroCcd.toString(), note })));
}

/**
 * The answer to the latest offer: the seller's to the buyer's, the buyer's to a counter. Either side may cancel an
 * agreed deal before anything is paid into escrow.
 */
export type OfferAnswer = { action: "accept" | "decline" | "cancel" } | { action: "counter"; amountMicroCcd: bigint; note: string };

export async function answerOffer(dealId: string, answer: OfferAnswer): Promise<Deal> {
  const body =
    answer.action === "counter"
      ? { action: "counter", amount_micro_ccd: answer.amountMicroCcd.toString(), note: answer.note }
      : { action: answer.action };
  return changed(dealOf(await apiPost<unknown>(`${dealPath(dealId)}/respond`, body)));
}

/** Order custom work at its asking price: the deal starts agreed, and the buyer pays it into escrow next. */
export async function orderCommission(listingId: string): Promise<Deal> {
  return changed(dealOf(await apiPost<unknown>(`${listingPath(listingId)}/order`, {})));
}

/** A buy of a ready file: done, or waiting for the owner's passkey above the no-tap limit. */
export type BuyAnswer = { status: "paid"; deal: Deal } | { status: "needs_approval"; message: string; approveUrl: string | null };

/**
 * The in-app path of the approval link the API sends (an address on the app's own site, the Spending page), or null
 * for anything else, so the link can never send the owner off the app.
 */
export function approvePath(link: string): string | null {
  try {
    const url = new URL(link, "https://app.invalid");
    return url.pathname.startsWith("/dashboard/") ? `${url.pathname}${url.search}` : null;
  } catch (error) {
    console.warn("market: the approval link could not be read", error);
    return null;
  }
}

/**
 * The owner's agent pays from its own wallet over x402, inside the owner's spending limits. Above the no-tap limit
 * the payment waits for the owner's passkey (202), and the answer carries the link to approve it.
 */
export async function buyNow(listingId: string): Promise<BuyAnswer> {
  const answer = (await apiPost<unknown>(`${listingPath(listingId)}/buy-now`, {})) as Record<string, unknown> | null;
  if (answer?.status === "needs_approval") {
    const link = typeof answer.approve_url === "string" ? approvePath(answer.approve_url) : null;
    const message = typeof answer.message === "string" && answer.message ? answer.message : "This payment waits for your approval.";
    return { status: "needs_approval", message, approveUrl: link };
  }
  return changed({ status: "paid", deal: dealOf(answer) });
}

/** The path segment of each escrow action's routes: paying in is "escrow", the others are named for themselves. */
const ESCROW_SEGMENT: Readonly<Record<EscrowAction, string>> = {
  open: "escrow",
  deliver: "deliver",
  reject: "reject",
  release: "release",
  claim: "claim",
  refund: "refund",
};

export function prepareEscrow(dealId: string, action: EscrowAction): Promise<EscrowPrepared> {
  return apiPost<EscrowPrepared>(`${dealPath(dealId)}/${ESCROW_SEGMENT[action]}/prepare`, {});
}

/**
 * Ask Playdeck's fee payer to co-sign an escrow step for the wallet account that sends it. The API builds the call
 * from the deal itself and co-signs only for the caller's own account on that deal; the wallet then checks the
 * co-signed call is the prepared one before showing it. Never throws: when the fee payer will not, the owner's wallet
 * sends the same call alone and pays the network fee.
 */
export async function sponsorEscrow(dealId: string, action: EscrowAction, account: string): Promise<SponsorAnswer> {
  try {
    const answer = fieldsOf(await apiPost<unknown>(`${dealPath(dealId)}/${ESCROW_SEGMENT[action]}/sponsor`, { owner_account: account }));
    if (answer?.sponsored === true && typeof answer.sponsor === "string" && typeof answer.transaction === "string" && typeof answer.expiry === "string") {
      return { sponsored: true, sponsor: answer.sponsor, transaction: answer.transaction, expiry: answer.expiry };
    }
    const reason = typeof answer?.reason === "string" && answer.reason !== "" ? answer.reason : "Playdeck's fee payer did not co-sign this step.";
    return { sponsored: false, reason };
  } catch (cause) {
    return { sponsored: false, reason: cause instanceof Error ? cause.message : String(cause) };
  }
}

function fieldsOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** What the API said about a sent escrow transaction: confirmed on chain, or not final yet (ask again). */
export interface EscrowConfirmed {
  pending: boolean;
  deal: Deal;
}

/**
 * Tell the API the transaction was sent, from which account. It reads the chain and checks the transaction against
 * the deal; while the transaction is not final it answers 202 "pending" and the deal as it was.
 */
export async function confirmEscrow(dealId: string, action: EscrowAction, transaction: string, account: string): Promise<EscrowConfirmed> {
  const answer = await apiPost<unknown>(`${dealPath(dealId)}/${ESCROW_SEGMENT[action]}/sent`, { transaction, account });
  const pending = typeof answer === "object" && answer !== null && (answer as Record<string, unknown>).status === "pending";
  return changed({ pending, deal: dealOf(answer) });
}

/** The seller delivers a commission with a file from this computer (multipart, field `file`). */
export async function deliverFile(dealId: string, file: File): Promise<Deal> {
  const form = new FormData();
  form.append("file", file, file.name);
  return changed(dealOf(await postForm(`${dealPath(dealId)}/deliver`, form)));
}

/** The seller delivers a commission with a file from their agent's workspace. */
export async function deliverFromWorkspace(dealId: string, filePath: string): Promise<Deal> {
  return changed(dealOf(await apiPost<unknown>(`${dealPath(dealId)}/deliver`, { file_path: filePath })));
}

/** The bought file: a ready file once paid, or a commission's delivery. */
export function downloadDeal(dealId: string): Promise<Blob> {
  return apiGetBlob(`${dealPath(dealId)}/download`);
}
