/**
 * Slack, as the agents' channels use it (plan 4.10, stage S10): the signature on every Events API request, and the
 * three Web API calls the one distributed Playdeck app makes.
 *
 * Docs (read 4 Dec 2026):
 * - docs.slack.dev/authentication/verifying-requests-from-slack: X-Slack-Signature is "v0=" and the hex HMAC-SHA256,
 *   keyed by the app's signing secret, of "v0:" + X-Slack-Request-Timestamp + ":" + the raw body, before it is
 *   parsed; refuse a timestamp more than five minutes from now; compare in constant time.
 * - docs.slack.dev/reference/methods/oauth.v2.access: POST, application/x-www-form-urlencoded, the client id and
 *   secret by HTTP Basic auth; redirect_uri must match the one the authorize step sent. The code lasts ten minutes
 *   (docs.slack.dev/authentication/installing-with-oauth).
 * - docs.slack.dev/reference/methods/chat.postMessage: chat:write, `channel`, `text`, `thread_ts`; about one message a
 *   second per channel; a 429 carries Retry-After.
 * - docs.slack.dev/reference/methods/auth.revoke: revokes the token it is called with. Revoking a bot token does not
 *   uninstall the app; it deactivates the bot user and removes it from its channels.
 *
 * Tokens go in a header only. Nothing here logs, puts a token in an answer, or reads a fetch error's message.
 */

import { hexToBytes } from "./channels-crypto";
import { field } from "./http";

const API_ORIGIN = "https://slack.com/api";
/* Long enough for Slack's slowest normal answer, short enough that the owner's request or a delivery does not hang. */
export const SLACK_TIMEOUT_MS = 10_000;
/* "Reject requests whose timestamp differs from local time by more than five minutes" (verifying-requests-from-slack). */
export const MAX_SIGNATURE_AGE_SECONDS = 5 * 60;

/* Matches a bot token as oauth.v2.access gives it: "xoxb-" and then letters, digits and "-". Checked before use. */
export const BOT_TOKEN_PATTERN = /^xoxb-[A-Za-z0-9-]{10,250}$/;
/* Matches a Slack id (workspace T..., user U... or W..., channel C..., D... or G..., app A...): capitals and digits. */
export const SLACK_ID_PATTERN = /^[A-Z0-9]{2,32}$/;
/* Matches a message timestamp as Slack writes it: seconds, a dot, then the sequence within that second. */
export const SLACK_TS_PATTERN = /^[0-9]{1,12}\.[0-9]{1,8}$/;
/* Matches the X-Slack-Request-Timestamp header: Unix seconds as plain digits. */
const TIMESTAMP_PATTERN = /^[0-9]{1,12}$/;
/* Matches the X-Slack-Signature header: version 0, then a SHA-256 HMAC in hex. */
const SIGNATURE_PATTERN = /^v0=[0-9a-f]{64}$/;
/* Matches an OAuth code as Slack hands it to the callback: letters, digits, dots and "-". */
export const OAUTH_CODE_PATTERN = /^[A-Za-z0-9.-]{10,200}$/;

const encoder = new TextEncoder();

export type SlackReply =
  | { readonly ok: true; readonly body: object }
  | {
      readonly ok: false;
      readonly kind: "refused";
      readonly status: number;
      /** Slack's `error`, such as invalid_auth or channel_not_found; "http_<status>" when it gave none. */
      readonly error: string;
      readonly retryAfterMs: number | null;
    }
  | { readonly ok: false; readonly kind: "unavailable"; readonly reason: "timeout" | "network" | "bad_answer" | "input_invalid" };

export interface ExchangeInput {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly code: string;
  readonly redirectUri: string;
}

export interface PostInput {
  readonly channel: string;
  readonly text: string;
  /** Post in this thread; null posts in the conversation itself (a direct message that was not in a thread). */
  readonly threadTs: string | null;
}

/** The three Slack calls. Replaceable, so tests stand in for Slack and nothing leaves the machine. */
export interface SlackApi {
  exchangeCode(input: ExchangeInput): Promise<SlackReply>;
  postMessage(token: string, input: PostInput): Promise<SlackReply>;
  revoke(token: string): Promise<SlackReply>;
}

export const fetchSlackApi: SlackApi = {
  async exchangeCode(input) {
    if (!OAUTH_CODE_PATTERN.test(input.code)) return { ok: false, kind: "unavailable", reason: "input_invalid" };
    const form = new URLSearchParams({ code: input.code, redirect_uri: input.redirectUri });
    const basic = btoa(`${input.clientId}:${input.clientSecret}`);
    return call("oauth.v2.access", `Basic ${basic}`, "application/x-www-form-urlencoded", form.toString());
  },

  async postMessage(token, input) {
    if (!BOT_TOKEN_PATTERN.test(token)) return { ok: false, kind: "unavailable", reason: "input_invalid" };
    const body: Record<string, unknown> = {
      channel: input.channel,
      text: input.text,
      // A link in an answer is not opened on the agent's behalf to draw a preview.
      unfurl_links: false,
      unfurl_media: false,
    };
    if (input.threadTs !== null) body["thread_ts"] = input.threadTs;
    return call("chat.postMessage", `Bearer ${token}`, "application/json; charset=utf-8", JSON.stringify(body));
  },

  async revoke(token) {
    if (!BOT_TOKEN_PATTERN.test(token)) return { ok: false, kind: "unavailable", reason: "input_invalid" };
    return call("auth.revoke", `Bearer ${token}`, "application/x-www-form-urlencoded", "");
  },
};

async function call(method: string, authorization: string, contentType: string, body: string): Promise<SlackReply> {
  let response: Response;
  try {
    response = await fetch(`${API_ORIGIN}/${method}`, {
      method: "POST",
      headers: { Authorization: authorization, "Content-Type": contentType, Accept: "application/json" },
      body,
      // The header carries a token or the client secret; Slack's API does not redirect, so a 3xx is never followed.
      redirect: "manual",
      signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return { ok: false, kind: "unavailable", reason: timedOut ? "timeout" : "network" };
  }
  return readSlackReply(response);
}

/** What one answer from the Web API means. Slack answers 200 with `ok: false` for most refusals. Exported for tests. */
export async function readSlackReply(response: Response): Promise<SlackReply> {
  const retryAfterMs = response.status === 429 ? retryAfter(response.headers.get("Retry-After")) : null;
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    if (response.status === 429) return { ok: false, kind: "refused", status: 429, error: "ratelimited", retryAfterMs };
    if (response.status >= 500) return { ok: false, kind: "unavailable", reason: "bad_answer" };
    return { ok: false, kind: "refused", status: response.status, error: `http_${response.status}`, retryAfterMs: null };
  }
  if (typeof body !== "object" || body === null) return { ok: false, kind: "unavailable", reason: "bad_answer" };
  if (response.ok && field(body, "ok") === true) return { ok: true, body };
  if (response.status >= 500) return { ok: false, kind: "unavailable", reason: "bad_answer" };
  const error = field(body, "error");
  const code = typeof error === "string" ? error.slice(0, 64) : `http_${response.status}`;
  return { ok: false, kind: "refused", status: response.status, error: code, retryAfterMs };
}

function retryAfter(header: string | null): number {
  const seconds = header === null ? Number.NaN : Number(header);
  // Slack sends whole seconds; a missing or odd header still waits a second rather than none.
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : 1000;
}

// ---- The signature on every Events API request ----

let cachedKey: { readonly secret: string; readonly key: Promise<CryptoKey> } | null = null;

function signingKey(secret: string): Promise<CryptoKey> {
  if (cachedKey === null || cachedKey.secret !== secret) {
    cachedKey = {
      secret,
      key: crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
    };
  }
  return cachedKey.key;
}

/**
 * Whether a request is Slack's, on the raw bytes before anything parses them. The expected HMAC and the presented one
 * are both 32 bytes, so timingSafeEqual compares equal lengths and its time tells nothing about either.
 */
export async function verifySlackRequest(
  signingSecret: string,
  timestampHeader: string | null,
  signatureHeader: string | null,
  body: Uint8Array<ArrayBuffer>,
  nowMs: number,
): Promise<boolean> {
  if (timestampHeader === null || signatureHeader === null) return false;
  if (!TIMESTAMP_PATTERN.test(timestampHeader) || !SIGNATURE_PATTERN.test(signatureHeader)) return false;
  if (Math.abs(nowMs / 1000 - Number(timestampHeader)) > MAX_SIGNATURE_AGE_SECONDS) return false;
  const presented = hexToBytes(signatureHeader.slice(3));
  if (presented === null) return false;
  const prefix = encoder.encode(`v0:${timestampHeader}:`);
  const signed = new Uint8Array(prefix.length + body.length);
  signed.set(prefix, 0);
  signed.set(body, prefix.length);
  const expected = new Uint8Array(await crypto.subtle.sign("HMAC", await signingKey(signingSecret), signed));
  return crypto.subtle.timingSafeEqual(expected, presented);
}

/** The bot token, team and bot user an oauth.v2.access answer holds. `teamName` is Slack's, not yet cleaned. */
export interface SlackInstallAnswer {
  readonly token: string;
  readonly teamId: string;
  readonly teamName: string;
  readonly botUserId: string;
  readonly appId: string;
  /** An install for a whole Enterprise Grid organization: refused, one workspace belongs to one agent. */
  readonly enterprise: boolean;
}

/** The install an oauth.v2.access answer describes, or null when it is not a bot install. */
export function readInstall(body: object): SlackInstallAnswer | null {
  const token = field(body, "access_token");
  const tokenType = field(body, "token_type");
  const botUserId = field(body, "bot_user_id");
  const appId = field(body, "app_id");
  const team = field(body, "team");
  const enterprise = field(body, "is_enterprise_install") === true;
  if (typeof token !== "string" || !BOT_TOKEN_PATTERN.test(token) || tokenType !== "bot") return null;
  if (typeof botUserId !== "string" || !SLACK_ID_PATTERN.test(botUserId)) return null;
  if (typeof appId !== "string" || !SLACK_ID_PATTERN.test(appId)) return null;
  const teamId = typeof team === "object" && team !== null ? field(team, "id") : undefined;
  const teamName = typeof team === "object" && team !== null ? field(team, "name") : undefined;
  if (!enterprise && (typeof teamId !== "string" || !SLACK_ID_PATTERN.test(teamId))) return null;
  return {
    token,
    teamId: typeof teamId === "string" ? teamId : "",
    teamName: typeof teamName === "string" ? teamName : "",
    botUserId,
    appId,
    enterprise,
  };
}
