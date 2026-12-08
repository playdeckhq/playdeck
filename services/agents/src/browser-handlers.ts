import { secondsUntilNextUtcDay } from "./caps";
import type {
  ActInput,
  BrowserApi,
  BrowserEnv,
  BrowserFailure,
  CloseOutcome,
  HandoffOutcome,
  PageOutcome,
  PageView,
  PreviewOutcome,
  ShotOutcome,
} from "./browser";
import { checkAction, checkOpenUrl, MAX_PAGE_URL_CHARS, MAX_READING_ID_CHARS, readExpectedTarget } from "./browser-policy";
import type { Env } from "./env";
import { bodyOf, entryFor, type Handler, type RouteContext } from "./handlers";
import { field, json, notFound, readJsonObject, refuse } from "./http";
import { logError } from "./log";

/*
 * The browser's routes (plan 4.7), for the API, which calls them as the agent's tools (D3). Each one asks the agent's
 * body first: `guard("browser")` refuses an agent that is off, stopped or below facts, after re-checking the level
 * with the API. Only then is the agent's browser (AgentBrowser, src/browser.ts) called. Closing is the exception: it
 * only ever lowers what can happen, so it works at any level, like the computer's stop.
 *
 * Usage: each open and each action counts 1 against the daily `outbound_requests` cap; so does an open held back for
 * the owner's yes, as one refused after a redirect does, since the count comes before the browser is asked. That cap
 * is the bound on what an agent fetches from the web from our address range, and a page the browser opens is such a
 * fetch. Browser time, what Browser Run bills by, has no cap: none of the cap kinds in caps.ts measures it. Until one
 * is added, the idle close bounds a session to ten minutes past its last call, and the outbound cap bounds the calls.
 *
 * Answers use snake_case. Everything the page wrote (title, text, element labels) is under `page`, marked untrusted.
 * The page's address is at the top as `url`: the API moves it under the page's untrusted part before the model sees it.
 */

/** Where the routes find the agent's browser. Production: the AGENT_BROWSER namespace, by the agent's name. */
export interface BrowserRouteDeps {
  browserFor(env: Env, name: string): BrowserApi | null;
}

export const productionBrowserDeps: BrowserRouteDeps = {
  browserFor(env, name) {
    const bindings: BrowserEnv = env;
    return bindings.AGENT_BROWSER === undefined ? null : bindings.AGENT_BROWSER.getByName(name);
  },
};

interface Ready {
  readonly name: string;
  readonly browser: BrowserApi;
}

/** The directory row and the browser for a browser route: unknown names are a 404, a half-made agent has none yet. */
async function readyFor(context: RouteContext, deps: BrowserRouteDeps): Promise<Ready | Response> {
  const entry = await entryFor(context);
  if (entry === null) return notFound();
  if (entry.state === "creating") return refuse(409, "not_ready");
  const browser = deps.browserFor(context.env, entry.name);
  if (browser === null) return refuse(503, "browser_not_configured");
  // A row marked off still reaches the body, whose guard answers 410.
  return { name: entry.name, browser };
}

/** The body's guard for the browser, then (when `charge`) one outbound request counted. Null when allowed. */
async function admit(context: RouteContext, name: string, charge: boolean): Promise<Response | null> {
  const body = await bodyOf(context.env, name);
  const verdict = await body.guard("browser");
  if (!verdict.allowed) return guardRefusal(verdict.reason);
  if (!charge) return null;
  const counted = await body.addUsage("outbound_requests", 1, context.now);
  if (counted.ok) return null;
  if (counted.reason !== "cap") return guardRefusal(counted.reason);
  const { day, used, cap, remaining } = counted;
  return refuse(
    429,
    "cap",
    { kind: "outbound_requests", day, used, cap, remaining },
    { "Retry-After": String(secondsUntilNextUtcDay(context.now)) },
  );
}

function guardRefusal(reason: "missing" | "off" | "stopped" | "level"): Response {
  switch (reason) {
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

function failure(outcome: BrowserFailure): Response {
  switch (outcome.reason) {
    case "busy":
      return refuse(429, "busy");
    case "no_session":
      return refuse(409, "no_session");
    case "page_changed":
      return refuse(409, "page_changed");
    case "target_not_found":
      return refuse(409, "target_not_found");
    case "needs_owner":
      return refuse(403, "needs_owner", { reason: "sign-in fields are the owner's to fill, through the hand-off" });
    case "handoff_unavailable":
      return refuse(409, "handoff_unavailable");
    case "url_refused":
      return refuse(403, "url_refused", { reason: outcome.detail, after_redirect: true });
    // A 409: nothing was opened, and the API asks the owner before it asks again with `confirmed`.
    case "needs_approval":
      return refuse(409, "needs_approval", { from_host: outcome.fromHost });
    // A 409, not a 5xx: the browser answered, the page did not load. The API tells the agent so, not "try again".
    case "page_failed":
      return refuse(409, "page_failed", { detail: outcome.detail });
    case "unavailable":
      return refuse(503, "browser_unavailable");
  }
}

function pageAnswer(name: string, page: PageView): Record<string, unknown> {
  return {
    name,
    url: page.url,
    ...(page.shotAt === undefined ? {} : { shot_at: page.shotAt }),
    page: {
      untrusted: true,
      title: page.title,
      text: page.text,
      text_truncated: page.truncated,
      elements: page.elements.map((element) => ({ ref: element.ref, tag: element.tag, type: element.type, label: element.label })),
    },
  };
}

function pageOrFailure(name: string, outcome: PageOutcome | PreviewOutcome): Response {
  if (!outcome.ok) return failure(outcome);
  if ("page" in outcome) return json(200, pageAnswer(name, outcome.page));
  const { preview } = outcome;
  return json(200, {
    name,
    url: preview.url,
    reading: preview.reading,
    preview: {
      untrusted: true,
      title: preview.title,
      target: {
        found: preview.target.found,
        sign_in: preview.target.isSignIn,
        tag: preview.target.tag,
        type: preview.target.type,
        label: preview.target.label,
      },
    },
  });
}

/** Calls the browser; a call that throws is a browser that could not be reached. */
async function callBrowser<T>(name: string, what: string, call: () => Promise<T>): Promise<T | Response> {
  try {
    return await call();
  } catch (error) {
    logError("browser_call_failed", error, { name, what });
    return refuse(503, "browser_unavailable");
  }
}

/*
 * The page an approved action must still be on: an address the browser reported, which may be longer than one the
 * agent may ask to open (redirects add to it), up to the longest page address passed on. Undefined means malformed.
 */
function parseExpectUrl(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === "string" && value.length <= MAX_PAGE_URL_CHARS && URL.canParse(value) ? value : undefined;
}

/* The reading an approved action was previewed on, as the preview named it. Undefined means malformed. */
function parseExpectReading(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === "string" && value !== "" && value.length <= MAX_READING_ID_CHARS ? value : undefined;
}

export function makeBrowserHandlers(deps: BrowserRouteDeps): {
  readonly browserOpen: Handler;
  readonly browserAct: Handler;
  readonly browserHandoff: Handler;
  readonly browserClose: Handler;
  readonly browserScreenshot: Handler;
} {
  const browserOpen: Handler = async (context) => {
    const ready = await readyFor(context, deps);
    if (ready instanceof Response) return ready;
    const parsed = await readJsonObject(context.request);
    if (!parsed.ok) return parsed.response;
    const checked = checkOpenUrl(field(parsed.value, "url"));
    if (!checked.ok) return checked.error === "url_invalid" ? refuse(400, "url_invalid") : refuse(403, "url_refused", { reason: checked.reason });
    // Sent only by the API, after the owner said yes to this open (mcp/tools/browser.py).
    const confirmed = field(parsed.value, "confirmed") ?? false;
    if (typeof confirmed !== "boolean") return refuse(400, "confirmed_invalid");
    const refused = await admit(context, ready.name, true);
    if (refused !== null) return refused;
    const input = { agent: ready.name, url: checked.url, confirmed };
    const outcome = await callBrowser(ready.name, "open", () => ready.browser.open(input));
    return outcome instanceof Response ? outcome : pageOrFailure(ready.name, outcome);
  };

  const browserAct: Handler = async (context) => {
    const ready = await readyFor(context, deps);
    if (ready instanceof Response) return ready;
    const parsed = await readJsonObject(context.request);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;
    const checked = checkAction(field(body, "action"), field(body, "target"), field(body, "value"));
    if (!checked.ok) return checked.error === "value_refused" ? refuse(403, "value_refused", { reason: checked.reason }) : refuse(400, checked.error);
    const preview = field(body, "preview") ?? false;
    if (typeof preview !== "boolean") return refuse(400, "preview_invalid");
    const expectUrl = parseExpectUrl(field(body, "expect_url"));
    if (expectUrl === undefined) return refuse(400, "expect_url_invalid");
    const expectReading = parseExpectReading(field(body, "expect_reading"));
    if (expectReading === undefined) return refuse(400, "expect_reading_invalid");
    const expectTarget = readExpectedTarget(field(body, "expect_target"));
    if (expectTarget === undefined) return refuse(400, "expect_target_invalid");
    // A preview acts on nothing, so it is not counted; it is still guarded, since it reads the page.
    const refused = await admit(context, ready.name, !preview);
    if (refused !== null) return refused;
    const input: ActInput = { agent: ready.name, action: checked.value, expectUrl, expectReading, expectTarget, preview };
    const outcome = await callBrowser(ready.name, "act", () => ready.browser.act(input));
    return outcome instanceof Response ? outcome : pageOrFailure(ready.name, outcome);
  };

  /*
   * GET, as the API calls it when the owner opens the hand-off page: the link is made then, never earlier, since it is
   * a bearer credential for the browser (browser-run/features/live-view/). Not counted: it opens nothing new.
   */
  const browserHandoff: Handler = async (context) => {
    const ready = await readyFor(context, deps);
    if (ready instanceof Response) return ready;
    const refused = await admit(context, ready.name, false);
    if (refused !== null) return refused;
    const outcome = await callBrowser<HandoffOutcome>(ready.name, "handoff", () => ready.browser.handoff({ agent: ready.name }));
    if (outcome instanceof Response) return outcome;
    if (!outcome.ok) return failure(outcome);
    return json(200, {
      name: ready.name,
      live_view_url: outcome.liveViewUrl,
      expires_at: outcome.expiresAt,
      idle_limit_ms: outcome.idleLimitMs,
    });
  };

  const browserClose: Handler = async (context) => {
    const ready = await readyFor(context, deps);
    if (ready instanceof Response) return ready;
    const outcome = await callBrowser<CloseOutcome>(ready.name, "close", () => ready.browser.close({ agent: ready.name }));
    return outcome instanceof Response ? outcome : json(200, { name: ready.name, closed: outcome.closed });
  };

  /*
   * The latest picture of the page, for the owner's Desktop (through the API's owner route only). Not guarded: it
   * opens and acts on nothing, and the picture goes with the session, which a Stop now, an off or a lower level closes.
   * 404 when there is none, with an empty body as every 404 here.
   */
  const browserScreenshot: Handler = async (context) => {
    const ready = await readyFor(context, deps);
    if (ready instanceof Response) return ready;
    const outcome = await callBrowser<ShotOutcome>(ready.name, "screenshot", () => ready.browser.screenshot());
    if (outcome instanceof Response) return outcome;
    if (!outcome.ok) return notFound();
    return new Response(outcome.jpeg, {
      status: 200,
      headers: {
        "Content-Type": "image/jpeg",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "x-shot-at": String(outcome.shotAt),
      },
    });
  };

  return { browserOpen, browserAct, browserHandoff, browserClose, browserScreenshot };
}

export const { browserOpen, browserAct, browserHandoff, browserClose, browserScreenshot } = makeBrowserHandlers(productionBrowserDeps);
