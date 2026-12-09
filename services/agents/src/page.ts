import { getAgentByName } from "agents";
import type { AgentBody } from "./body";
import { findByName, type DirectoryEntry } from "./directory";
import type { Env } from "./env";
import type { Handler } from "./handlers";
import { refuse } from "./http";
import type { ApiBinding } from "./level-source";
import { logError } from "./log";
import { isReservedName, isWellFormedName } from "./names";
import { readPublicFacts } from "./page-facts";
import { STYLE, renderNotFound, renderPage, type AgentState } from "./page-html";
import { itemsForSale, servePublicMarket } from "./market-handlers";

/**
 * The agent's public page (plan section 4.5): who answers for the agent and what Concordium says about it, read live
 * from the API. Public, read-only, no sign-in and never a cookie. Served at GET /p/:name on the workers.dev address,
 * and at GET / on `<name>.<agent domain>` once the domain exists.
 *
 * An unknown, malformed or half-made name gets one identical 404 page that never says which. A switched-off agent's
 * page still renders: showing that it is off is the point of a live check. When the API does not answer in time the
 * page renders anyway and says the checks could not be read.
 */

/** What the page needs of the Worker's bindings. The Worker's own Env has all of it. */
export interface PageEnv {
  readonly DIRECTORY: D1Database;
  readonly AGENT_BODY: DurableObjectNamespace<AgentBody>;
  readonly API: ApiBinding;
  readonly API_KEY?: string;
  /** The agent domain, such as `agents.example`, once it exists (stage S4). Unset: no hostname is an agent's page. */
  readonly AGENT_DOMAIN?: string;
  /** The market's photos (MARKET-SPEC section 4). Unset: photos on agent hosts answer 404. */
  readonly WORKSPACES?: R2Bucket;
}

export interface PageOptions {
  readonly now?: number;
  /** How long to wait for the API. Unset: the level re-check's wait (level-source.ts, DEFAULT_TIMEOUT_MS). */
  readonly timeoutMs?: number;
}

/*
 * A full page is cached for a minute: the API's own checks are at most a minute old (services/api/api/agent_public.py),
 * so a revoke shows within about two. A page with any part that could not be read is kept only briefly: the API keeps
 * reading what it could not wait for, so the next visit a few seconds later gets the whole answer.
 */
const CACHE_FULL = "public, max-age=60";
const CACHE_FALLBACK = "public, max-age=10";
/* A name being made gets its page within seconds, so "no agent here" is never kept. */
const CACHE_NOT_FOUND = "no-store";

let styleHash: Promise<string> | null = null;

/** The CSP hash of the page's one style block, worked out once per isolate. */
function styleSourceHash(): Promise<string> {
  styleHash ??= crypto.subtle
    .digest("SHA-256", new TextEncoder().encode(STYLE))
    .then((digest) => `'sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}'`)
    .catch((error: unknown) => {
      // Not kept: the next request works it out again instead of failing for the life of the isolate.
      styleHash = null;
      throw error;
    });
  return styleHash;
}

async function htmlResponse(status: number, html: string, cacheControl: string): Promise<Response> {
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": cacheControl,
    // No script, no frame, no form, no base, nothing from any other site: only this page's own style block, by hash.
    "Content-Security-Policy": [
      "default-src 'none'",
      `style-src ${await styleSourceHash()}`,
      // 'self' for the "For sale" photos, which this Worker serves at /market/photos/ on the same host.
      "img-src data: 'self'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'none'",
    ].join("; "),
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  return new Response(html, { status, headers });
}

export function notFoundPage(): Promise<Response> {
  return htmlResponse(404, renderNotFound(), CACHE_NOT_FOUND);
}

/** active, stopped or off, as the directory and the agent's body say. Null when an active row has no body behind it. */
async function stateOf(env: PageEnv, entry: DirectoryEntry, now: number): Promise<AgentState | null> {
  // Off is for good in the directory, so the body need not be asked.
  if (entry.state === "off") return "off";
  const view = await (await getAgentByName<Env, AgentBody>(env.AGENT_BODY, entry.name)).view(now);
  if (view === null) {
    logError("page_body_missing", new Error("directory row without a body"), { name: entry.name });
    return null;
  }
  if (view.off) return "off";
  return view.stopped ? "stopped" : "active";
}

export async function servePublicPage(env: PageEnv, name: string, options: PageOptions = {}): Promise<Response> {
  if (!isWellFormedName(name)) return notFoundPage();
  const entry = await findByName(env.DIRECTORY, name);
  if (entry === null || entry.state === "creating") return notFoundPage();
  const state = await stateOf(env, entry, options.now ?? Date.now());
  if (state === null) return notFoundPage();

  const reading = await readPublicFacts({
    api: env.API,
    apiKey: env.API_KEY,
    userId: entry.userId,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  const facts = reading.ok ? reading.facts : null;
  const forSale = state === "active" ? await itemsForSale(env, entry, options.now ?? Date.now()) : [];
  const html = renderPage({ name: entry.name, state, facts, forSale });
  return htmlResponse(200, html, facts === null || facts.unread.size > 0 ? CACHE_FALLBACK : CACHE_FULL);
}

/** GET /p/:name, for the route table. */
export const publicPage: Handler = (context) => servePublicPage(context.env, context.params["name"] ?? "", { now: context.now });

/**
 * The agent's name when `hostname` is `<name>.<agentDomain>`, one label deep and well formed; otherwise null. A
 * wildcard certificate covers one level of subdomain only, and names never hold a dot, so a deeper host is no agent's.
 */
export function agentNameFromHost(hostname: string, agentDomain: string | undefined): string | null {
  if (agentDomain === undefined || agentDomain.length === 0) return null;
  const suffix = `.${agentDomain.toLowerCase()}`;
  const host = hostname.toLowerCase();
  if (!host.endsWith(suffix)) return null;
  const label = host.slice(0, -suffix.length);
  return isWellFormedName(label) ? label : null;
}

/**
 * True when `hostname` is one of our own hosts under the agent domain (`app.`, `api.`, `gate.`, `www.` and the rest of
 * the reserved names). The wildcard route that brings agents' pages here matches those hosts too, and a route runs
 * before a host's own Worker or site (workers/configuration/routing/routes: "Routes ... take precedence if configured
 * on the same hostname"), so the Worker must hand such a request on untouched instead of answering "no agent here".
 */
export function isOwnHost(hostname: string, agentDomain: string | undefined): boolean {
  if (agentDomain === undefined || agentDomain.length === 0) return false;
  const suffix = `.${agentDomain.toLowerCase()}`;
  const host = hostname.toLowerCase();
  return host.endsWith(suffix) && isReservedName(host.slice(0, -suffix.length));
}

/**
 * For the Worker's fetch, first, before the route table: an answer for every host under the agent domain, null for any
 * other host (the Worker's own address, and the domain's apex). Under the agent domain only GET / on an agent's name is
 * a page (HEAD / too, with the same headers and no body), and GET /market/... the market's public reads; every other
 * host, path and method there gets the same 404, so no other route is ever reached under it.
 *
 * Plain http under the agent domain is sent to https with a 301 before anything is read, and every answer over https
 * carries Strict-Transport-Security, so a browser that saw the page once never asks over plain http again.
 *
 * The promise never rejects. It runs outside the route table's try/catch, so a D1 or body failure is logged and
 * answered here with the same 500 the route table gives, instead of escaping the Worker as an uncaught error.
 */
export function servePageForHost(request: Request, env: PageEnv): Promise<Response> | null {
  const domain = env.AGENT_DOMAIN?.toLowerCase();
  if (domain === undefined || domain.length === 0) return null;
  const url = new URL(request.url);
  if (!url.hostname.toLowerCase().endsWith(`.${domain}`)) return null;
  if (url.protocol === "http:") return Promise.resolve(toHttps(url));
  return pageForHost(request, url, env, domain)
    .catch((error: unknown) => {
      logError("route_failed", error, { route: "public_page_host" });
      return refuse(500, "internal");
    })
    .then((response) => secured(response, request.method === "HEAD"));
}

/*
 * One year. No includeSubDomains: the other hosts under the agent domain belong to other Workers and the site, which
 * answer for themselves.
 */
const HSTS = "max-age=31536000";

function toHttps(url: URL): Response {
  const secure = new URL(url);
  secure.protocol = "https:";
  return new Response(null, { status: 301, headers: { Location: secure.toString(), "Cache-Control": "public, max-age=3600" } });
}

/** The answer with HSTS added, and without its body for a HEAD request. */
function secured(response: Response, head: boolean): Response {
  const headers = new Headers(response.headers);
  headers.set("Strict-Transport-Security", HSTS);
  return new Response(head ? null : response.body, { status: response.status, statusText: response.statusText, headers });
}

async function pageForHost(request: Request, url: URL, env: PageEnv, domain: string): Promise<Response> {
  const name = agentNameFromHost(url.hostname, domain);
  const readOnly = request.method === "GET" || request.method === "HEAD";
  if (name === null || !readOnly) return notFoundPage();
  // The market's public reads answer on every agent's host too (MARKET-SPEC section 4), so the page's photos load.
  if (url.pathname.startsWith("/market/")) return servePublicMarket(env, url, Date.now()) ?? notFoundPage();
  if (url.pathname !== "/") return notFoundPage();
  return servePublicPage(env, name);
}
