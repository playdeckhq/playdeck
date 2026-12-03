/**
 * The owner's hand-off to their agent's remote browser (services/api/api/agent_browser.py). When a page asks for a
 * sign-in or a check, the agent sends its owner here, and the owner opens a live view of the browser and does it
 * themselves. The API finds the owner's agent from the sign-in, so nothing here names an agent.
 */
import { apiGet } from "./api";

/** The live view's own host. The API passes on no other link; the page checks again before it shows one. */
const LIVE_VIEW_HOST = "live.browser.run";

/*
 * What the owner is told about their sign-in. Only what the browser checks (services/agents/src/browser-policy.ts):
 * it refuses to type into password boxes and boxes a page marks for a one-time code, and its reading leaves out field
 * values and the content of editing boxes it can find (one inside a shadow root it cannot), hence the advice to clear.
 */
export const SIGN_IN_WORDS =
  "Your agent won't type into password boxes or boxes a page marks for a one-time code. When it reads the page, it " +
  "skips what is typed into boxes, but it can miss some. Clear anything private you typed but didn't send before " +
  "you hand the page back. When you are done, tell your agent in your chat.";

/*
 * Once a live view was made, the browser holds back an open to a host other than the one it is on until the owner
 * says yes (services/agents/src/browser.ts). Another site is always another host, so the sentence never says more.
 */
export const OTHER_SITE_WORDS =
  "After you get a live view, your agent asks you before it opens a page on another site, since the browser may " +
  "hold your sign-in.";

export interface Handoff {
  /** Whoever holds this link controls the browser: it is shown to the owner only, and never kept. */
  live_view_url: string;
  /** Unix milliseconds after which the link can no longer be opened. */
  expires_at: number;
  /** How long the browser stays open with nothing happening. */
  idle_limit_ms: number;
}

/** A fresh live-view link, made now. Never cached: each one must be opened within a few minutes. */
export async function getHandoff(): Promise<Handoff> {
  const answer = await apiGet<unknown>("/api/agent/browser/handoff", { noCache: true });
  if (!isHandoff(answer)) throw new Error("The answer did not hold a live view.");
  return answer;
}

function isHandoff(value: unknown): value is Handoff {
  if (typeof value !== "object" || value === null) return false;
  const link: unknown = Reflect.get(value, "live_view_url");
  const expiresAt: unknown = Reflect.get(value, "expires_at");
  const idleLimit: unknown = Reflect.get(value, "idle_limit_ms");
  return typeof link === "string" && isLiveViewLink(link) && Number.isFinite(expiresAt) && Number.isFinite(idleLimit);
}

/** An https link on the live view's own host, with no user name or password in it. */
export function isLiveViewLink(link: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(link);
  } catch {
    // Not logged: the error's message repeats the link, and the link is a credential for the browser.
    return false;
  }
  return parsed.protocol === "https:" && parsed.hostname === LIVE_VIEW_HOST && !parsed.username && !parsed.password;
}
