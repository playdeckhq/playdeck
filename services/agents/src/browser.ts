/**
 * The agent's remote browser (plan section 4.7): one browser session per agent, held by `AgentBrowser`, a Durable
 * Object keyed by the agent's name. Only the browser routes (src/browser-handlers.ts) call it, after the agent's body
 * has allowed the call; it decides nothing about levels, modes or caps itself, except that its idle check closes the
 * session once the body says the agent may no longer browse (stopped, off, or below facts).
 *
 * The session is Browser Run's (developers.cloudflare.com/browser-run/). Its id is kept in storage, so a call after
 * this object was evicted connects to the same session again (browser-run/features/reuse-sessions/). It is closed
 * after IDLE_LIMIT_MS with no call; Browser Run's own keep_alive closes it too if this object is gone by then.
 */

import { getAgentByName } from "agents";
import { DurableObject } from "cloudflare:workers";
import type { BrowserWorker } from "@cloudflare/puppeteer";
import type { AgentBody } from "./body";
import {
  MAX_TEXT_CHARS,
  MAX_TITLE_CHARS,
  checkLiveViewUrl,
  cutText,
  isSameTarget,
  readPageAnswer,
  readTarget,
  refusalForFinalUrl,
  selectorFor,
  type BrowserAction,
  type ExpectedTarget,
  type PageElement,
  type TargetInfo,
} from "./browser-policy";
import { puppeteerDriver } from "./browser-puppeteer";
import type { Env } from "./env";
import { describeError, logError, logInfo, logWarning } from "./log";

/**
 * The bindings the browser needs, beside the body's own (src/env.ts). Optional, so a deployment without them answers
 * 503 browser_not_configured instead of failing to start. AGENT_BODY is listed so this type shares a key with Env and
 * Env is assignable to it.
 */
export interface BrowserEnv {
  readonly AGENT_BODY: Env["AGENT_BODY"];
  /** Browser Run (wrangler.jsonc: "browser": { "binding": "BROWSER" }). Only AgentBrowser uses it. */
  readonly BROWSER?: BrowserWorker;
  /** One browser per agent, keyed by the agent's name. Only the browser routes use it. */
  readonly AGENT_BROWSER?: DurableObjectNamespace<AgentBrowser>;
}

/*
 * Ten idle minutes, the plan's figure (4.7) and the Agents SDK browser's default ("an idle browser stays alive for up
 * to 10 minutes", developers.cloudflare.com/agents/tools/browser/). A hand-off must happen inside it.
 */
export const IDLE_LIMIT_MS = 10 * 60_000;
/*
 * Browser Run's own inactivity timeout for the session, in ms (browser-run/puppeteer/, keep_alive, at most 1200000).
 * Set to the idle limit, so a session this object lost track of still ends on its own.
 */
export const KEEP_ALIVE_MS = IDLE_LIMIT_MS;
/* How often the idle check runs while a session is open: a Stop now or an off closes the browser within this. */
export const CHECK_EVERY_MS = 60_000;
/*
 * How long a live-view link can be used to start watching: the docs' default, 5 minutes (browser-run/features/
 * live-view/, expiresInMs). Once the owner is connected the view lasts as long as the session.
 */
export const LIVE_VIEW_EXPIRES_MS = 5 * 60_000;
/* A navigation that has not reached DOMContentLoaded by then is not coming. */
export const NAVIGATION_TIMEOUT_MS = 30_000;
/* How long an action waits for its target to appear. */
export const ACTION_TIMEOUT_MS = 10_000;

// ---- What the browser itself does: a driver (Puppeteer in production, a fake in tests) ----

/** A navigation the browser's request filter stopped: the address and the rule it broke. */
export interface RefusedNavigation {
  readonly url: string;
  readonly reason: string;
}

/** One tab of the session, with every request it makes passed through the policy (browser-policy.ts). */
export interface BrowserPage {
  /** Throws on a failed navigation; `lastRefusedNavigation` then says whether the filter stopped it. */
  goto(url: string, timeoutMs: number): Promise<void>;
  url(): string;
  title(): Promise<string>;
  /*
   * The next three run a script in the page (browser-policy.ts) and return what it gave back, unchecked: code on the
   * page can change what the script sees and returns, so the keeper checks every answer.
   */
  /** The page's visible text, cut to `maxChars` + 1, and its listed elements, each marked with a ref. */
  read(maxChars: number): Promise<unknown>;
  /** What the target is (targetScript). */
  inspect(selector: string): Promise<unknown>;
  /** Submits the target's form: "submitted" when it did (submitScript). */
  submit(selector: string): Promise<unknown>;
  /** Waits for the target, then clicks it as a person would. Throws when it does not appear in time. */
  click(selector: string, timeoutMs: number): Promise<void>;
  /** Replaces the target field's content. Throws when it does not appear in time. */
  fill(selector: string, value: string, timeoutMs: number): Promise<void>;
  /** The values selected; empty when no option has that value. Throws when the target is not a select. */
  select(selector: string, value: string): Promise<readonly string[]>;
  /** Waits briefly for the page to settle after a navigation or an action. Never throws for a page that keeps busy. */
  settle(): Promise<void>;
  /** The main-frame navigation the filter stopped since the last call, or null. Reading it clears it. */
  takeRefusedNavigation(): RefusedNavigation | null;
  /** A live-view link for this tab, as the browser gave it (unchecked). */
  liveView(expiresInMs: number): Promise<unknown>;
  /** Leaves a page that may not be shown. */
  blank(): Promise<void>;
  /** A JPEG of the visible page (browser-puppeteer.ts: SHOT_QUALITY, at most SHOT_MAX_WIDTH wide). */
  screenshot(): Promise<Uint8Array>;
}

export interface BrowserSession {
  readonly sessionId: string;
  isConnected(): boolean;
  /** The session's one tab, made on first use. */
  page(): Promise<BrowserPage>;
  /** Ends the session for good. */
  close(): Promise<void>;
}

export interface BrowserDriver {
  launch(keepAliveMs: number): Promise<BrowserSession>;
  /** Throws when the session has ended. */
  connect(sessionId: string): Promise<BrowserSession>;
}

// ---- What the keeper answers ----

/** The page as the agent gets it. Everything under `page` is the page's own content: untrusted. */
export interface PageView {
  readonly url: string;
  readonly title: string;
  readonly text: string;
  readonly truncated: boolean;
  readonly elements: readonly PageElement[];
  /** When the picture of this page was taken; absent when none was. */
  readonly shotAt?: number;
}

export type BrowserFailure =
  | {
      readonly ok: false;
      readonly reason: "busy" | "no_session" | "unavailable" | "page_changed" | "target_not_found" | "needs_owner" | "handoff_unavailable";
    }
  /* `detail` is the policy's reason or the browser's error code, never the page's own words. */
  | { readonly ok: false; readonly reason: "url_refused" | "page_failed"; readonly detail: string }
  /* An open that would take a browser the owner had in hand to another site. `fromHost` is the site it is on now. */
  | { readonly ok: false; readonly reason: "needs_approval"; readonly fromHost: string };

export type PageOutcome = { readonly ok: true; readonly page: PageView } | BrowserFailure;

/** What an action would touch, shown to the owner before they approve it. Title and target are the page's own words. */
export interface ActionPreview {
  readonly url: string;
  readonly title: string;
  readonly target: TargetInfo;
  /** The reading the target's ref belongs to: an approval given for it holds only until the page is read again. */
  readonly reading: string;
}

export type PreviewOutcome = { readonly ok: true; readonly preview: ActionPreview } | BrowserFailure;
export type HandoffOutcome =
  | { readonly ok: true; readonly liveViewUrl: string; readonly expiresAt: number; readonly idleLimitMs: number }
  | BrowserFailure;
export type CloseOutcome = { readonly ok: true; readonly closed: boolean };
export type ShotOutcome = { readonly ok: true; readonly jpeg: Uint8Array; readonly shotAt: number } | { readonly ok: false };

export interface OpenInput {
  readonly agent: string;
  readonly url: string;
  /** The owner said yes to this open, so it may leave the site of a browser they had in hand. */
  readonly confirmed: boolean;
}

export interface ActInput {
  readonly agent: string;
  readonly action: BrowserAction;
  /** The page the owner approved this action on. A page that moved on since is not acted on. */
  readonly expectUrl: string | null;
  /** The reading the owner approved this action on. Once the page was read again, its refs may name other elements. */
  readonly expectReading: string | null;
  /** The target as the owner saw it. An element that no longer reads the same is not acted on. */
  readonly expectTarget: ExpectedTarget | null;
  /** Say what the action would touch, without doing it. */
  readonly preview: boolean;
}

/** The calls the browser routes make, by RPC to AgentBrowser in production. */
export interface BrowserApi {
  open(input: OpenInput): Promise<PageOutcome>;
  act(input: ActInput): Promise<PageOutcome | PreviewOutcome>;
  handoff(input: { readonly agent: string }): Promise<HandoffOutcome>;
  close(input: { readonly agent: string }): Promise<CloseOutcome>;
  /** The latest picture of the page, kept from the last open or act. */
  screenshot(): Promise<ShotOutcome>;
}

// ---- The keeper: one session per agent, closed when idle ----

/** What the keeper keeps across evictions. */
export interface KeeperStore {
  get(key: string): Promise<unknown>;
  put(key: string, value: string | number | Uint8Array): Promise<void>;
  delete(key: string): Promise<boolean>;
  setAlarm(at: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface KeeperDeps {
  readonly driver: BrowserDriver;
  readonly store: KeeperStore;
  readonly now: () => number;
  /** Whether the agent may still browse, by its body's stored state (no re-check). */
  readonly mayBrowse: (agent: string) => Promise<boolean>;
}

const SESSION_KEY = "session_id";
const LAST_USED_KEY = "last_used";
const AGENT_KEY = "agent";
/* The id of the latest reading: a new one each time the page's refs are numbered again. */
const READING_KEY = "reading";
/* When a live view of this session was last made: from then on the session may hold the owner's sign-ins. */
const HANDED_OFF_KEY = "handed_off";
/*
 * The latest picture of the page and when it was taken. One per agent, replaced by the next; kept in storage so the
 * owner can still see it after this object was evicted, and gone with the session (#forget), since it can show what the
 * owner signed in to.
 */
const SHOT_KEY = "shot";
const SHOT_AT_KEY = "shot_at";

function hostOf(href: string): string {
  return URL.canParse(href) ? new URL(href).hostname : "";
}

/** A short, fixed description of a failed navigation: the browser's error code, never the page's own words. */
function navigationDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  // Matches Chrome's network error codes as they appear in navigation errors: "net::" then upper-case letters and _.
  const code = /net::[A-Z_]+/.exec(message);
  if (code !== null) return code[0];
  return error instanceof Error && error.name === "TimeoutError" ? "timeout" : "navigation_failed";
}

/**
 * One agent's browser session and its idle clock. Calls are taken one at a time: a second call while one runs is
 * refused with `busy`, never queued, so an action is never applied to a page the agent has not seen.
 */
export class BrowserKeeper implements BrowserApi {
  #session: BrowserSession | null = null;
  #busy = false;

  constructor(private readonly deps: KeeperDeps) {}

  async open(input: OpenInput): Promise<PageOutcome> {
    return this.#exclusive(input.agent, async () => {
      const session = await this.#sessionFor(input.agent, true);
      if (session === null) return { ok: false, reason: "unavailable" };
      const page = await session.page();
      if (!input.confirmed && (await this.#leavesHandedOffSite(page, input.url))) {
        return { ok: false, reason: "needs_approval", fromHost: hostOf(page.url()) };
      }
      const navigated = await this.#navigate(page, input.url);
      if (navigated !== null) return navigated;
      return this.#withShot(page, await this.#reading(page));
    });
  }

  async act(input: ActInput): Promise<PageOutcome | PreviewOutcome> {
    return this.#exclusive(input.agent, async () => {
      const session = await this.#sessionFor(input.agent, false);
      if (session === null) return { ok: false, reason: "no_session" };
      const page = await session.page();
      if (input.expectUrl !== null && page.url() !== input.expectUrl) return { ok: false, reason: "page_changed" };
      if (input.expectReading !== null && (await this.deps.store.get(READING_KEY)) !== input.expectReading) {
        return { ok: false, reason: "page_changed" };
      }
      if (input.preview) return this.#preview(page, input.action);
      if (input.expectTarget !== null) {
        const moved = await this.#targetMoved(page, input.action.target, input.expectTarget);
        if (moved !== null) return moved;
      }
      const done = await this.#perform(page, input.action);
      if (done !== null) return done;
      await page.settle();
      const refused = page.takeRefusedNavigation();
      if (refused !== null) return { ok: false, reason: "url_refused", detail: refused.reason };
      return this.#withShot(page, await this.#reading(page));
    });
  }

  /**
   * A live-view link for the owner (browser-run/features/live-view/). Counts as use, so the session's idle clock
   * starts again when the owner is handed the browser.
   */
  async handoff(input: { readonly agent: string }): Promise<HandoffOutcome> {
    return this.#exclusive(input.agent, async () => {
      const session = await this.#sessionFor(input.agent, false);
      if (session === null) return { ok: false, reason: "no_session" };
      const page = await session.page();
      let offered: unknown;
      try {
        offered = await page.liveView(LIVE_VIEW_EXPIRES_MS);
      } catch (error) {
        // The browser did not make a link (the command is missing or timed out). Said plainly, never a made-up link.
        logError("browser_live_view_failed", error, { agent: input.agent });
        return { ok: false, reason: "handoff_unavailable" };
      }
      const liveViewUrl = checkLiveViewUrl(offered);
      if (liveViewUrl === null) {
        logWarning("browser_live_view_refused", { agent: input.agent });
        return { ok: false, reason: "handoff_unavailable" };
      }
      // Kept before the link leaves: whether or not the owner opens it, the session may hold their sign-ins from now.
      await this.deps.store.put(HANDED_OFF_KEY, this.deps.now());
      return { ok: true, liveViewUrl, expiresAt: this.deps.now() + LIVE_VIEW_EXPIRES_MS, idleLimitMs: IDLE_LIMIT_MS };
    });
  }

  /** The latest picture, or none. Not exclusive: it reads what the last call kept, and acts on nothing. */
  async screenshot(): Promise<ShotOutcome> {
    const jpeg = await this.deps.store.get(SHOT_KEY);
    const shotAt = await this.deps.store.get(SHOT_AT_KEY);
    if (!(jpeg instanceof Uint8Array) || typeof shotAt !== "number") return { ok: false };
    return { ok: true, jpeg, shotAt };
  }

  /** Closes the session for good. Allowed at any level and while stopped: closing only ever lowers what can happen. */
  async close(input: { readonly agent: string }): Promise<CloseOutcome> {
    await this.deps.store.put(AGENT_KEY, input.agent);
    return { ok: true, closed: await this.#closeSession("asked") };
  }

  /**
   * The idle check, run by the alarm. Closes the session after IDLE_LIMIT_MS without a call, or at once when the body
   * no longer lets the agent browse. A body that cannot be asked counts as no: the browser closes (fail closed).
   */
  async checkIdle(): Promise<void> {
    const sessionId = await this.deps.store.get(SESSION_KEY);
    if (typeof sessionId !== "string") return;
    const agent = await this.deps.store.get(AGENT_KEY);
    let allowed = false;
    if (typeof agent === "string") {
      try {
        allowed = await this.deps.mayBrowse(agent);
      } catch (error) {
        logError("browser_guard_failed", error, { agent });
      }
    }
    if (!allowed) {
      await this.#closeSession("not_allowed");
      return;
    }
    // A call in progress is use: its page is not closed under it. It marks the session used when it ends.
    if (this.#busy) {
      await this.deps.store.setAlarm(this.deps.now() + CHECK_EVERY_MS);
      return;
    }
    const lastUsed = await this.deps.store.get(LAST_USED_KEY);
    const idleSince = typeof lastUsed === "number" ? lastUsed : 0;
    if (this.deps.now() - idleSince >= IDLE_LIMIT_MS) {
      await this.#closeSession("idle");
      return;
    }
    await this.deps.store.setAlarm(Math.min(idleSince + IDLE_LIMIT_MS, this.deps.now() + CHECK_EVERY_MS));
  }

  // ---- Internals ----

  async #exclusive<T>(agent: string, run: () => Promise<T | BrowserFailure>): Promise<T | BrowserFailure> {
    if (this.#busy) return { ok: false, reason: "busy" };
    this.#busy = true;
    try {
      await this.deps.store.put(AGENT_KEY, agent);
      try {
        return await run();
      } finally {
        // Armed even when the call threw: a session it launched first must still meet the idle and guard check, or
        // a Stop now would leave it open until Browser Run's own keep_alive.
        await this.#touch();
      }
    } finally {
      this.#busy = false;
    }
  }

  /** Marks the session used now and makes sure an idle check is due. Only when a session is open. */
  async #touch(): Promise<void> {
    if (this.#session === null) return;
    const now = this.deps.now();
    await this.deps.store.put(LAST_USED_KEY, now);
    await this.deps.store.setAlarm(now + CHECK_EVERY_MS);
  }

  /**
   * The agent's session: the one in memory, else the stored one connected again, else (when `create`) a new one.
   * Null when there is none and none may be made, or when making one failed.
   */
  async #sessionFor(agent: string, create: boolean): Promise<BrowserSession | null> {
    if (this.#session !== null && this.#session.isConnected()) return this.#session;
    this.#session = null;
    const stored = await this.deps.store.get(SESSION_KEY);
    if (typeof stored === "string") {
      try {
        this.#session = await this.deps.driver.connect(stored);
        return this.#session;
      } catch (error) {
        // Ended on Browser Run's side (its keep_alive, a release, a crash): its tabs and sign-ins are gone with it.
        logInfo("browser_session_gone", { agent, error: describeError(error) });
        await this.#forget();
      }
    }
    if (!create) return null;
    try {
      this.#session = await this.deps.driver.launch(KEEP_ALIVE_MS);
    } catch (error) {
      // Over the account's browser limits, or Browser Run is down. Nothing was opened.
      logError("browser_launch_failed", error, { agent });
      return null;
    }
    await this.deps.store.put(SESSION_KEY, this.#session.sessionId);
    logInfo("browser_session_started", { agent });
    return this.#session;
  }

  async #navigate(page: BrowserPage, url: string): Promise<BrowserFailure | null> {
    page.takeRefusedNavigation();
    try {
      await page.goto(url, NAVIGATION_TIMEOUT_MS);
    } catch (error) {
      const refused = page.takeRefusedNavigation();
      if (refused !== null) return { ok: false, reason: "url_refused", detail: refused.reason };
      return { ok: false, reason: "page_failed", detail: navigationDetail(error) };
    }
    await page.settle();
    const refused = page.takeRefusedNavigation();
    if (refused !== null) return this.#leave(page, refused.reason);
    return null;
  }

  /**
   * Whether this open would take the browser off the site it is on after a live view of it was made. From then the
   * session may hold the owner's sign-ins, and an open is a request made with them (one that acts, or carries words out
   * in its address), so another site is the owner's to allow. The site it is on stays the agent's to read.
   */
  async #leavesHandedOffSite(page: BrowserPage, url: string): Promise<boolean> {
    if (typeof (await this.deps.store.get(HANDED_OFF_KEY)) !== "number") return false;
    const here = hostOf(page.url());
    return here === "" || here !== hostOf(url);
  }

  /** The page as the agent sees it, after checking where the browser really ended up. */
  async #reading(page: BrowserPage): Promise<PageOutcome> {
    const finalUrl = page.url();
    const refusal = refusalForFinalUrl(finalUrl);
    if (refusal !== null) return this.#leave(page, refusal);
    const title = await this.#title(page);
    // A new id before the refs are numbered again, so an approval given on the last reading can tell it is stale even
    // when this read fails halfway.
    await this.deps.store.put(READING_KEY, crypto.randomUUID());
    const reading = readPageAnswer(await page.read(MAX_TEXT_CHARS));
    return {
      ok: true,
      page: { url: finalUrl, title, text: reading.text, truncated: reading.truncated, elements: reading.elements },
    };
  }

  /**
   * Takes the owner's picture of a page the agent was just shown, and marks the answer with its time. Only after a
   * reading that passed the final-address check, so no refused page is ever pictured. A picture that fails is logged
   * and left out; the action itself still stands.
   */
  async #withShot(page: BrowserPage, outcome: PageOutcome): Promise<PageOutcome> {
    if (!outcome.ok) return outcome;
    try {
      const jpeg = await page.screenshot();
      const shotAt = this.deps.now();
      await this.deps.store.put(SHOT_KEY, jpeg);
      await this.deps.store.put(SHOT_AT_KEY, shotAt);
      return { ok: true, page: { ...outcome.page, shotAt } };
    } catch (error) {
      // The error's name only: a message from the page's browser can quote the page's address.
      logWarning("browser_screenshot_failed", { error: error instanceof Error ? error.name : "unknown" });
      return outcome;
    }
  }

  async #title(page: BrowserPage): Promise<string> {
    return cutText(await page.title(), MAX_TITLE_CHARS).text;
  }

  /** A page that may not be shown is left at once, so nothing more is read from it or done on it. */
  async #leave(page: BrowserPage, reason: string): Promise<BrowserFailure> {
    try {
      await page.blank();
    } catch (error) {
      logError("browser_blank_failed", error);
    }
    return { ok: false, reason: "url_refused", detail: reason };
  }

  async #preview(page: BrowserPage, action: BrowserAction): Promise<PreviewOutcome> {
    const url = page.url();
    const refusal = refusalForFinalUrl(url);
    if (refusal !== null) return this.#leave(page, refusal);
    const target = readTarget(await page.inspect(selectorFor(action.target)));
    return { ok: true, preview: { url, title: await this.#title(page), target, reading: await this.#readingId() } };
  }

  /** The latest reading's id. A session never read yet (its open failed) gets one now: its refs are as they are. */
  async #readingId(): Promise<string> {
    const stored = await this.deps.store.get(READING_KEY);
    if (typeof stored === "string") return stored;
    const minted = crypto.randomUUID();
    await this.deps.store.put(READING_KEY, minted);
    return minted;
  }

  /** Null when the target still reads as the owner saw it; else why the approved step is not done. */
  async #targetMoved(page: BrowserPage, target: string, expected: ExpectedTarget): Promise<BrowserFailure | null> {
    const now = readTarget(await page.inspect(selectorFor(target)));
    if (!now.found) return { ok: false, reason: "target_not_found" };
    return isSameTarget(now, expected) ? null : { ok: false, reason: "page_changed" };
  }

  /** Does one action. Null when done; a failure when it could not be. */
  async #perform(page: BrowserPage, action: BrowserAction): Promise<BrowserFailure | null> {
    const selector = selectorFor(action.target);
    try {
      switch (action.action) {
        case "click":
          await page.click(selector, ACTION_TIMEOUT_MS);
          return null;
        case "type": {
          const target = readTarget(await page.inspect(selector));
          if (!target.found) return { ok: false, reason: "target_not_found" };
          if (target.isSignIn) return { ok: false, reason: "needs_owner" };
          await page.fill(selector, action.value ?? "", ACTION_TIMEOUT_MS);
          return null;
        }
        case "select": {
          const chosen = await page.select(selector, action.value ?? "");
          return chosen.length === 0 ? { ok: false, reason: "target_not_found" } : null;
        }
        case "submit": {
          const result = await page.submit(selector);
          return result === "submitted" ? null : { ok: false, reason: "target_not_found" };
        }
      }
    } catch (error) {
      // The target never appeared, or is not the kind of element the action needs. The page's own message is not
      // passed on: it is the page's text.
      logInfo("browser_action_failed", { action: action.action, error: describeError(error) });
      return { ok: false, reason: "target_not_found" };
    }
  }

  /** Closes the session, in memory or by its stored id. True when there was one to close. */
  async #closeSession(why: "asked" | "idle" | "not_allowed"): Promise<boolean> {
    const stored = await this.deps.store.get(SESSION_KEY);
    let session = this.#session;
    if (session === null && typeof stored === "string") {
      try {
        session = await this.deps.driver.connect(stored);
      } catch (error) {
        // Already ended on Browser Run's side: nothing is left to close.
        logInfo("browser_session_gone", { error: describeError(error) });
      }
    }
    const hadOne = session !== null || typeof stored === "string";
    if (session !== null) {
      try {
        await session.close();
      } catch (error) {
        // Forgotten anyway: Browser Run's keep_alive ends a session nobody uses.
        logError("browser_close_failed", error, { why });
      }
    }
    await this.#forget();
    if (hadOne) logInfo("browser_session_closed", { why });
    return hadOne;
  }

  async #forget(): Promise<void> {
    this.#session = null;
    await this.deps.store.delete(SESSION_KEY);
    await this.deps.store.delete(LAST_USED_KEY);
    await this.deps.store.delete(READING_KEY);
    await this.deps.store.delete(HANDED_OFF_KEY);
    await this.deps.store.delete(SHOT_KEY);
    await this.deps.store.delete(SHOT_AT_KEY);
    await this.deps.store.deleteAlarm();
  }
}

// ---- The Durable Object ----

/**
 * One browser per agent, keyed by the agent's name. Only the browser routes reach it, and only after the agent's
 * body allowed the call (src/browser-handlers.ts). Its alarm is the idle check.
 */
export class AgentBrowser extends DurableObject<BrowserEnv> {
  readonly keeper: BrowserKeeper;

  constructor(ctx: DurableObjectState, env: BrowserEnv) {
    super(ctx, env);
    const storage = ctx.storage;
    this.keeper = new BrowserKeeper({
      driver: puppeteerDriver(env.BROWSER),
      store: {
        get: (key) => storage.get(key),
        put: (key, value) => storage.put(key, value),
        delete: (key) => storage.delete(key),
        setAlarm: (at) => storage.setAlarm(at),
        deleteAlarm: () => storage.deleteAlarm(),
      },
      now: () => Date.now(),
      mayBrowse: async (agent) => {
        const body = await getAgentByName<Env, AgentBody>(env.AGENT_BODY, agent);
        return (await body.guard("browser", { recheck: false })).allowed;
      },
    });
  }

  open(input: OpenInput): Promise<PageOutcome> {
    return this.keeper.open(input);
  }

  act(input: ActInput): Promise<PageOutcome | PreviewOutcome> {
    return this.keeper.act(input);
  }

  handoff(input: { readonly agent: string }): Promise<HandoffOutcome> {
    return this.keeper.handoff(input);
  }

  close(input: { readonly agent: string }): Promise<CloseOutcome> {
    return this.keeper.close(input);
  }

  screenshot(): Promise<ShotOutcome> {
    return this.keeper.screenshot();
  }

  override async alarm(): Promise<void> {
    await this.keeper.checkIdle();
  }
}
