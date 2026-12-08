/**
 * The production driver for the agent's browser: Browser Run through @cloudflare/puppeteer
 * (developers.cloudflare.com/browser-run/puppeteer/). Every HTTP request the session's one tab makes (its frames
 * included) goes through request interception and the policy in browser-policy.ts, so a redirect or a script that leads
 * to a refused host is stopped before it leaves, not only noticed afterwards.
 *
 * Interception is set on that tab, so what runs outside it is handled apart:
 *   - service workers: the tab bypasses them, so none of its requests is answered by a worker's own unfiltered fetch;
 *   - popups and new tabs a page opens: closed as soon as Puppeteer reports them (the live view shows the one tab);
 *   - WebSockets (the Fetch domain sees HTTP only): each one the tab opens is checked by its creation event, and a
 *     refused host makes the tab leave the page, which closes its sockets.
 * The last two act after the fact, so a popup's first requests, or a socket's handshake, can leave before they are
 * stopped; and a service worker or a worker can still fetch on its own. The checks bound a page that tries. Browser
 * Run's outboundByHost does not close the gap: it routes only plain-HTTP requests to hosts named exactly in its map
 * (developers.cloudflare.com/browser-run/features/outbound-workers/), so HTTPS and every other host pass it by.
 */

import puppeteer, { type Browser, type BrowserWorker, type HTTPRequest, type Page } from "@cloudflare/puppeteer";
import { pageReadingScript, refusalForRequest, refusalForWebSocket, submitScript, targetScript } from "./browser-policy";
import type { BrowserDriver, BrowserPage, BrowserSession, RefusedNavigation } from "./browser";
import { describeError, logError, logInfo } from "./log";

/* After DOMContentLoaded, a page that keeps loading (ads, analytics) is read anyway after this long. */
const SETTLE_TIMEOUT_MS = 3_000;
/* Quiet for this long counts as settled. */
const SETTLE_IDLE_MS = 500;
/* How long a live-view call may take before the hand-off is reported unavailable. */
const LIVE_VIEW_CALL_TIMEOUT_MS = 10_000;
/* The owner's picture of the page (shared spec "Workflows and live view", section 2): JPEG quality about 60, at most
 * 1280 pixels wide. */
export const SHOT_QUALITY = 60;
export const SHOT_MAX_WIDTH = 1280;

class NotConfigured extends Error {
  constructor() {
    super("no BROWSER binding: the browser is not set up in this deployment");
    this.name = "NotConfigured";
  }
}

/** A driver over the BROWSER binding. Without one, every launch and connect throws, so the keeper answers unavailable. */
export function puppeteerDriver(binding: BrowserWorker | undefined): BrowserDriver {
  return {
    async launch(keepAliveMs) {
      if (binding === undefined) throw new NotConfigured();
      return new PuppeteerSession(await puppeteer.launch(binding, { keep_alive: keepAliveMs }));
    },
    async connect(sessionId) {
      if (binding === undefined) throw new NotConfigured();
      return new PuppeteerSession(await puppeteer.connect(binding, sessionId));
    },
  };
}

/** What the driver needs of a new browser target to close it; a Puppeteer Target has both. */
export interface OpenedTarget {
  type(): string;
  page(): Promise<{ close(): Promise<void> } | null>;
}

/**
 * Closes a page target that is not the session's tab: a popup or a new tab a page opened, which request interception
 * does not cover. Before the tab is chosen nothing is closed, since the tab being made is itself a new target. True
 * when it closed one.
 */
export async function closeIfOtherTab(target: OpenedTarget, tab: object | null): Promise<boolean> {
  if (tab === null || target.type() !== "page") return false;
  const page = await target.page();
  if (page === null || page === tab) return false;
  await page.close();
  return true;
}

/**
 * What the tab does with a WebSocket it opened: a refused host is remembered as a refused navigation, so the agent's
 * call says so, and the tab leaves the page, which closes its sockets.
 */
export function socketWatcher(remember: (refused: RefusedNavigation) => void, leave: () => Promise<void>): (url: string) => void {
  return (url) => {
    const refusal = refusalForWebSocket(url);
    if (refusal === null) return;
    remember({ url, reason: refusal });
    logInfo("browser_socket_refused", { host: hostOf(url), reason: refusal });
    leave().catch((error: unknown) => logError("browser_blank_failed", error));
  };
}

class PuppeteerSession implements BrowserSession {
  readonly sessionId: string;
  #page: PuppeteerPage | null = null;
  #tab: Page | null = null;

  constructor(private readonly browser: Browser) {
    this.sessionId = browser.sessionId();
    browser.on("targetcreated", (target) => {
      closeIfOtherTab(target, this.#tab)
        .then((closed) => {
          if (closed) logInfo("browser_popup_closed", {});
        })
        .catch((error: unknown) => logError("browser_popup_close_failed", error));
    });
  }

  isConnected(): boolean {
    return this.browser.connected;
  }

  async page(): Promise<BrowserPage> {
    if (this.#page !== null) return this.#page;
    const existing = await this.browser.pages();
    const page = existing[0] ?? (await this.browser.newPage());
    this.#tab = page;
    // A popup left from before a reconnect ran unfiltered all along: it goes too.
    for (const extra of existing.slice(1)) await extra.close();
    // Interception belongs to this connection: a reconnect sets it up again on its own page object.
    this.#page = await PuppeteerPage.guarded(page);
    return this.#page;
  }

  async close(): Promise<void> {
    await this.browser.close();
  }
}

class PuppeteerPage implements BrowserPage {
  #refused: RefusedNavigation | null = null;

  private constructor(private readonly page: Page) {}

  static async guarded(page: Page): Promise<PuppeteerPage> {
    const wrapped = new PuppeteerPage(page);
    page.setDefaultTimeout(SETTLE_TIMEOUT_MS * 4);
    // A request a service worker answers is fetched by the worker, where this tab's interception never sees it.
    await page.setBypassServiceWorker(true);
    await page.setRequestInterception(true);
    page.on("request", (request) => wrapped.#filter(request));
    const watch = socketWatcher(
      (refused) => {
        wrapped.#refused = refused;
      },
      () => wrapped.blank(),
    );
    const cdp = await page.createCDPSession();
    cdp.on("Network.webSocketCreated", (event) => watch(event.url));
    await cdp.send("Network.enable");
    return wrapped;
  }

  /** Lets a request go on or stops it, by browser-policy.ts. A refused main-frame navigation is remembered. */
  #filter(request: HTTPRequest): void {
    const url = request.url();
    const refusal = refusalForRequest(url);
    if (refusal === null) {
      request.continue().catch((error: unknown) => logError("browser_continue_failed", error));
      return;
    }
    if (request.isNavigationRequest() && request.frame() === this.page.mainFrame()) this.#refused = { url, reason: refusal };
    logInfo("browser_request_refused", { host: hostOf(url), reason: refusal });
    request.abort("blockedbyclient").catch((error: unknown) => logError("browser_abort_failed", error));
  }

  async goto(url: string, timeoutMs: number): Promise<void> {
    await this.page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
  }

  url(): string {
    return this.page.url();
  }

  title(): Promise<string> {
    return this.page.title();
  }

  read(maxChars: number): Promise<unknown> {
    return this.page.evaluate(pageReadingScript(maxChars));
  }

  inspect(selector: string): Promise<unknown> {
    return this.page.evaluate(targetScript(selector));
  }

  submit(selector: string): Promise<unknown> {
    return this.page.evaluate(submitScript(selector));
  }

  async click(selector: string, timeoutMs: number): Promise<void> {
    await this.page.waitForSelector(selector, { visible: true, timeout: timeoutMs });
    await this.page.click(selector);
  }

  async fill(selector: string, value: string, timeoutMs: number): Promise<void> {
    await this.page.waitForSelector(selector, { visible: true, timeout: timeoutMs });
    // Select what is there first, so typing replaces it as a person's select-all and type would.
    await this.page.click(selector, { count: 3 });
    await this.page.keyboard.press("Backspace");
    if (value !== "") await this.page.type(selector, value);
  }

  select(selector: string, value: string): Promise<readonly string[]> {
    return this.page.select(selector, value);
  }

  async settle(): Promise<void> {
    try {
      await this.page.waitForNetworkIdle({ idleTime: SETTLE_IDLE_MS, timeout: SETTLE_TIMEOUT_MS });
    } catch (error) {
      // A page that never goes quiet is read as it is; only the wait's own timeout means that.
      if (!(error instanceof Error && error.name === "TimeoutError")) throw error;
    }
  }

  takeRefusedNavigation(): RefusedNavigation | null {
    const refused = this.#refused;
    this.#refused = null;
    return refused;
  }

  /** browser-run/features/live-view/: the Cloudflare.getLiveView command, in "tab" mode (one page, no DevTools). */
  async liveView(expiresInMs: number): Promise<unknown> {
    const cdp = await this.page.createCDPSession();
    try {
      const answer = await cdp.send("Cloudflare.getLiveView", { mode: "tab", expiresInMs }, { timeout: LIVE_VIEW_CALL_TIMEOUT_MS });
      return answer.devtoolsFrontendUrl;
    } finally {
      await cdp.detach().catch((error: unknown) => logInfo("browser_cdp_detach_failed", { error: describeError(error) }));
    }
  }

  async blank(): Promise<void> {
    await this.page.goto("about:blank");
  }

  /** The visible part of the page only (no full-page capture), cut to SHOT_MAX_WIDTH when the viewport is wider. */
  async screenshot(): Promise<Uint8Array> {
    const viewport = this.page.viewport();
    const clip =
      viewport !== null && viewport.width > SHOT_MAX_WIDTH ? { clip: { x: 0, y: 0, width: SHOT_MAX_WIDTH, height: viewport.height } } : {};
    return this.page.screenshot({ type: "jpeg", quality: SHOT_QUALITY, ...clip });
  }
}

function hostOf(url: string): string {
  return URL.canParse(url) ? new URL(url).hostname : "unparseable";
}
