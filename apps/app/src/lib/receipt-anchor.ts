/**
 * The public receipt check (/receipt/<hash>): asks Playdeck's gate whether an anchor on Concordium covers one
 * receipt. The gate answers any web page (it sends `Access-Control-Allow-Origin: *`), asks for no key and writes
 * nothing, so the question goes straight from the visitor's browser to the gate, with no cookie and no sign-in.
 *
 * Gate side: services/gateway/src/app.ts, anchoredPublicly (GET /receipts/:hash/anchor). Its answers:
 *   200 {found: false} | {found: true, anchored: false}
 *       | {found: true, anchored: true, inRecord, onChain, transaction, at}
 *   400 bad_receipt_hash, 404 not_found (no receipts on that gate), 429 rate_limited, 503 record_unavailable |
 *   chain_unavailable.
 */
import { isTransactionHash } from "./explorer";

// Matches one or more slashes at the end of the address, so a setting written with one still joins paths cleanly.
const TRAILING_SLASHES = /\/+$/;
const GATE = (process.env.NEXT_PUBLIC_GATE_URL || "https://gate.playdeck.co").replace(TRAILING_SLASHES, "");

/** The gate reads its whole record and asks a Concordium node once per check. Past this it is taken as not answering. */
const CHECK_TIMEOUT_MS = 20_000;

// Matches a receipt hash as the gate writes it: a SHA-256 in lower-case hex, exactly 64 characters of 0 to 9 and a to f.
const RECEIPT_HASH = /^[0-9a-f]{64}$/;

export function isReceiptHash(value: string): boolean {
  return RECEIPT_HASH.test(value);
}

/** What someone pasted, as a receipt hash: spaces around it dropped and capitals lowered, as the gate reads one. */
export function receiptHashOf(typed: string): string | null {
  const hash = typed.trim().toLowerCase();
  return RECEIPT_HASH.test(hash) ? hash : null;
}

export type Unavailable = "record" | "chain" | "gate";

export type AnchorAnswer =
  /** An anchor covers the receipt, the record still leads to the anchored hash, and the transaction carries it. */
  | { kind: "anchored"; transaction: string | null; at: Date | null }
  /** An anchor was written after the receipt, but one of the gate's two checks of it did not hold. */
  | { kind: "broken"; inRecord: boolean; onChain: boolean; transaction: string | null; at: Date | null }
  /** The receipt is in the gate's record, and no anchor covers it yet. */
  | { kind: "pending" }
  /** The gate's record holds no receipt with this hash. */
  | { kind: "not-found" }
  /** Too many checks from this address. The gate's limit is counted per minute. */
  | { kind: "busy" }
  | { kind: "unavailable"; reason: Unavailable };

type Fields = { [key: string]: unknown };

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function dateOf(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time);
}

/** The gate's 200 answer, read field by field. Anything it does not recognise is the gate not answering properly. */
function answerOf(body: unknown): AnchorAnswer {
  if (!isFields(body) || typeof body.found !== "boolean") return { kind: "unavailable", reason: "gate" };
  if (!body.found) return { kind: "not-found" };
  if (body.anchored === false) return { kind: "pending" };
  if (body.anchored !== true || typeof body.inRecord !== "boolean" || typeof body.onChain !== "boolean") {
    return { kind: "unavailable", reason: "gate" };
  }
  // The transaction becomes a link, so only a value written as a transaction hash is kept.
  const transaction = typeof body.transaction === "string" && isTransactionHash(body.transaction) ? body.transaction : null;
  const at = dateOf(body.at);
  if (body.inRecord && body.onChain) return { kind: "anchored", transaction, at };
  return { kind: "broken", inRecord: body.inRecord, onChain: body.onChain, transaction, at };
}

function unavailableOf(body: unknown): AnchorAnswer {
  const error = isFields(body) ? body.error : null;
  if (error === "record_unavailable") return { kind: "unavailable", reason: "record" };
  if (error === "chain_unavailable") return { kind: "unavailable", reason: "chain" };
  return { kind: "unavailable", reason: "gate" };
}

async function readAnswer(res: Response): Promise<AnchorAnswer> {
  if (res.status === 200) return answerOf(await res.json());
  // The gate's Retry-After is not read: it is not a header a browser shows another origin's page unless the answer
  // names it in Access-Control-Expose-Headers, and the gate's does not, so it would always read as missing here.
  if (res.status === 429) return { kind: "busy" };
  if (res.status === 503) return unavailableOf(await res.json());
  console.info(`receipt check: the gate answered ${res.status}`);
  return { kind: "unavailable", reason: "gate" };
}

/**
 * Ask the gate about one receipt. Never rejects with a failure of the gate or the network: each comes back as an
 * answer that says the check could not be made. Rejects only when `signal` stops the request, since the caller
 * asked for that and has nothing to show.
 */
export async function checkReceiptAnchor(hash: string, signal: AbortSignal): Promise<AnchorAnswer> {
  if (!RECEIPT_HASH.test(hash)) throw new Error("checkReceiptAnchor needs a receipt hash: 64 lower-case hex characters");
  // One controller stops the request either when the caller stops asking or when the gate takes too long.
  const request = new AbortController();
  const stop = () => request.abort();
  signal.addEventListener("abort", stop, { once: true });
  // A listener added after the caller already stopped would never fire.
  if (signal.aborted) stop();
  const timer = setTimeout(stop, CHECK_TIMEOUT_MS);
  try {
    const res = await fetch(`${GATE}/receipts/${hash}/anchor`, { cache: "no-store", credentials: "omit", signal: request.signal });
    return await readAnswer(res);
  } catch (error) {
    if (signal.aborted) throw error;
    // Offline, refused by the browser, timed out, or an answer that is not JSON (a proxy's error page while the
    // gate is down): the check could not be made, and the page says so.
    console.info("receipt check: the gate could not be asked", error);
    return { kind: "unavailable", reason: "gate" };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}
