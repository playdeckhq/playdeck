/**
 * API helper — wraps fetch calls to the Python backend.
 * Automatically attaches the Supabase JWT as a Bearer token.
 *
 * GETs are wrapped in a stale-while-revalidate cache so navigating
 * between pages renders instantly from the last response and refetches
 * fresh data in the background. Mutations (POST/PATCH/DELETE) bypass
 * the cache and call `invalidate(prefix)` for affected paths so the
 * next read pulls fresh state.
 */
import { getSupabase } from "./supabase";

export const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

/**
 * A call that came back with an error. `message` is fit to show a person: the API's own `detail`
 * when it wrote one in words, otherwise a plain line for the status. `body` keeps the whole answer
 * for the console.
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

// Validation errors (422) carry a list, and a crash may carry nothing useful, so only a string
// `detail` is shown as it is.
const PLAIN_BY_STATUS: Record<number, string> = {
  401: "You are signed out. Sign in again.",
  403: "That is not yours to change.",
  404: "That could not be found. It may have been removed.",
  429: "Too many tries. Wait a minute and try again.",
};

export async function apiFailure(res: Response, { signingIn = false }: { signingIn?: boolean } = {}): Promise<ApiError> {
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch (parseError) {
    // A proxy or a crash answered in plain text or HTML: keep it as it came for the console.
    console.debug("the API answered without JSON", res.status, parseError);
  }
  const detail = typeof body === "object" && body !== null && "detail" in body ? body.detail : null;
  // A 401 detail is the token check's own wording, which means nothing to the person. While
  // signing in, a 401 says why the sign-in was refused, in words.
  if (typeof detail === "string" && detail.trim() !== "" && (res.status !== 401 || signingIn)) {
    return new ApiError(res.status, detail, body);
  }
  const plain = PLAIN_BY_STATUS[res.status]
    ?? (res.status >= 500 ? "Something went wrong on our side. Try again in a minute." : "That did not work. Try again.");
  return new ApiError(res.status, plain, body);
}

async function getAuthHeaders(): Promise<Record<string, string>> {
  const sb = getSupabase();
  const {
    data: { session },
  } = await sb.auth.getSession();

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };

  if (session?.access_token) {
    headers["Authorization"] = `Bearer ${session.access_token}`;
  }
  return headers;
}

/**
 * Drop-in `fetch` for backend URLs that need the signed-in user's JWT.
 * Every user-scoped backend route now requires it (api/guards.py), so use
 * this — or apiGet/apiPost/… — instead of a bare `fetch` for anything under
 * /api/* that isn't explicitly public. Caller-supplied headers win.
 */
export async function authFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has("Authorization")) {
    const {
      data: { session },
    } = await getSupabase().auth.getSession();
    if (session?.access_token) {
      headers.set("Authorization", `Bearer ${session.access_token}`);
    }
  }
  if (isPlainGet(init)) return sharedGet(url, headers);
  return reach(url, { ...init, headers });
}

/**
 * `fetch`, except that a request which never reached the server fails with words a person can act on. The
 * browser's own text for it ("Failed to fetch", "Load failed") would otherwise be shown as the error.
 */
export async function reach(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (error) {
    // fetch rejects with a TypeError only when the request could not be made; a stopped request is a DOMException.
    if (!(error instanceof TypeError)) throw error;
    throw new Error("The server could not be reached. Check your connection, then try again.", { cause: error });
  }
}

// When a dashboard page opens, several parts of it ask the backend for the same thing at the same moment
// (the persona's status alone was asked for five times), and the hosted backend answers them one after
// another, so the page waited for the last. A plain GET that is already on its way is shared instead:
// each caller gets its own copy of the one answer. Nothing is kept once it has landed, so no caller ever
// reads an older answer than it would have got by asking itself.
const GETS_ON_THE_WAY = new Map<string, Promise<Response>>();

// The hosted API stops after a quiet half hour and restarts after a deploy; a request landing in those few seconds
// never reaches it, or comes back as a 503 the platform wrote. A GET changes nothing, so it is asked once more after
// a short wait before the page says the server could not be reached.
const GET_RETRY_AFTER_MS = 1500;

/** A plain GET, asked a second time if the first never reached the API or found it starting up. */
export async function getTwice(
  url: string,
  headers: Headers,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
): Promise<Response> {
  try {
    const first = await reach(url, { headers });
    if (first.status !== 503) return first;
  } catch (error) {
    if (!(error instanceof Error) || !(error.cause instanceof TypeError)) throw error;
  }
  await wait(GET_RETRY_AFTER_MS);
  return reach(url, { headers });
}

/** True for a GET that carries nothing but headers, so two of them to one address are the same request. */
function isPlainGet(init: RequestInit): boolean {
  const method = (init.method ?? "GET").toUpperCase();
  return method === "GET" && Object.keys(init).every((key) => key === "method" || key === "headers");
}

async function sharedGet(url: string, headers: Headers): Promise<Response> {
  // The token is part of the key so an answer is never shared across two sign-ins.
  const key = `${headers.get("Authorization") ?? ""}\n${url}`;
  let onTheWay = GETS_ON_THE_WAY.get(key);
  if (!onTheWay) {
    onTheWay = getTwice(url, headers).finally(() => GETS_ON_THE_WAY.delete(key));
    GETS_ON_THE_WAY.set(key, onTheWay);
  }
  // A Response body can be read once, so every caller reads a clone.
  return (await onTheWay).clone();
}

/**
 * One-time code for /api/oauth/<provider>/authorize — replaces putting the
 * session JWT in the URL (?token=), where it leaked into logs and history.
 */
export async function getOAuthConnectCode(): Promise<string> {
  const res = await authFetch(`${API_BASE}/api/oauth/connect-code`, { method: "POST" });
  if (!res.ok) throw new Error(`connect-code failed (${res.status})`);
  const { code } = (await res.json()) as { code: string };
  return code;
}

export async function getTelegramLinkCode(): Promise<string> {
  const res = await authFetch(`${API_BASE}/api/telegram/link-code`, { method: "POST" });
  if (!res.ok) throw await apiFailure(res);
  const { code } = (await res.json()) as { code: string };
  return code;
}

// ── SWR cache for GET responses ─────────────────────────────────────
// Tiny in-memory cache keyed on the request path. We don't bucket by
// user — Supabase signs the user out via a hard navigation that drops
// the module-level Map, and tokens rotate the JWT, so cross-user
// leakage can't happen in practice. The cache survives client-side
// route changes (the most common navigation), which is the whole point.
interface CacheEntry<T = unknown> {
  value: T;
  freshUntil: number; // ms epoch — past this we still serve but kick a refetch
  hardUntil: number;  // ms epoch — past this we wait for the network
}

const CACHE = new Map<string, CacheEntry>();
const INFLIGHT = new Map<string, Promise<unknown>>();
const DEFAULT_FRESH_MS = 5_000;   // 5 s — instant nav-back without a flicker
const DEFAULT_HARD_MS  = 60_000;  // 60 s — serve stale if the network is slow

async function rawGet<T>(path: string, signal?: AbortSignal): Promise<T> {
  const headers = await getAuthHeaders();
  const res = signal
    ? await reach(`${API_BASE}${path}`, { headers, signal })
    : await sharedGet(`${API_BASE}${path}`, new Headers(headers));
  if (!res.ok) throw await apiFailure(res);
  return res.json() as Promise<T>;
}

export interface ApiGetOptions {
  /** Bypass the cache entirely. */
  noCache?: boolean;
  /** Override the fresh window (ms). Default 5 s. */
  freshMs?: number;
  /** Optional abort signal for uncached reads. */
  signal?: AbortSignal;
}

export async function apiGet<T = unknown>(
  path: string,
  opts: ApiGetOptions = {},
): Promise<T> {
  if (opts.noCache) return rawGet<T>(path, opts.signal);

  const now = Date.now();
  const cached = CACHE.get(path) as CacheEntry<T> | undefined;

  // Within the hard window → return cached. If stale (past freshUntil),
  // also kick a background refresh so the next reader gets newer data.
  if (cached && now < cached.hardUntil) {
    if (now >= cached.freshUntil && !INFLIGHT.has(path)) {
      const p = rawGet<T>(path)
        .then((value) => {
          const fresh = opts.freshMs ?? DEFAULT_FRESH_MS;
          CACHE.set(path, {
            value,
            freshUntil: Date.now() + fresh,
            hardUntil: Date.now() + DEFAULT_HARD_MS,
          });
          return value;
        })
        .finally(() => INFLIGHT.delete(path));
      INFLIGHT.set(path, p);
    }
    return cached.value;
  }

  // Cold or past-hard. Dedupe concurrent first-loads on the same path
  // so a page hitting /api/groups/ three times in quick succession only
  // fires one network request.
  const inflight = INFLIGHT.get(path) as Promise<T> | undefined;
  if (inflight) return inflight;

  const p = rawGet<T>(path)
    .then((value) => {
      const fresh = opts.freshMs ?? DEFAULT_FRESH_MS;
      CACHE.set(path, {
        value,
        freshUntil: Date.now() + fresh,
        hardUntil: Date.now() + DEFAULT_HARD_MS,
      });
      return value;
    })
    .finally(() => INFLIGHT.delete(path));
  INFLIGHT.set(path, p);
  return p;
}

/**
 * A GET whose answer is a file, such as a picture, and not JSON. Never cached: the picture changes under one address.
 * Fails with an ApiError, like the other calls, when the answer is not a success.
 */
export async function apiGetBlob(path: string, signal?: AbortSignal): Promise<Blob> {
  const res = await authFetch(`${API_BASE}${path}`, { signal, cache: "no-store" });
  if (!res.ok) throw await apiFailure(res);
  return res.blob();
}

/**
 * Drop cache entries whose paths START WITH the prefix. Call after
 * mutations so the next GET pulls fresh state — e.g.
 * `invalidate("/api/groups/")` after creating, leaving, or archiving
 * a group.
 */
export function invalidate(prefix: string): void {
  for (const k of Array.from(CACHE.keys())) {
    if (k.startsWith(prefix)) CACHE.delete(k);
  }
}

export async function apiPost<T = unknown>(
  path: string,
  body: unknown
): Promise<T> {
  const headers = await getAuthHeaders();
  const res = await reach(`${API_BASE}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await apiFailure(res);
  return res.json();
}

export async function apiDelete<T = unknown>(path: string): Promise<T> {
  const headers = await getAuthHeaders();
  const res = await reach(`${API_BASE}${path}`, {
    method: "DELETE",
    headers,
  });
  if (!res.ok) throw await apiFailure(res);
  return res.json();
}

export async function apiPut<T = unknown>(path: string, body: unknown): Promise<T> {
  const headers = await getAuthHeaders();
  const res = await reach(`${API_BASE}${path}`, {
    method: "PUT",
    headers,
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await apiFailure(res);
  return res.json();
}

export async function apiPatch<T = unknown>(
  path: string,
  body: unknown,
): Promise<T> {
  const headers = await getAuthHeaders();
  const res = await reach(`${API_BASE}${path}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await apiFailure(res);
  return res.json();
}
