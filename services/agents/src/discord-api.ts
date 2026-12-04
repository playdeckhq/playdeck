/**
 * Discord, as the agents' channels use it (plan 4.10, stage S10): the HTTP interactions endpoint's signature check, the
 * one call that answers a question (editing an interaction's original response), and the one-time registration of
 * the /ask command. No gateway socket: reading ordinary Discord messages is cut (plan 8, "If something slips").
 *
 * Docs (read 4 Dec 2026):
 * - docs.discord.com/developers/interactions/overview: every request carries X-Signature-Ed25519 and
 *   X-Signature-Timestamp; the app must validate them each time and answer a failed check with 401. Discord sends
 *   requests with bad signatures on purpose, and removes an endpoint that takes them.
 * - docs.discord.com/developers/interactions/receiving-and-responding: answer within 3 seconds; PONG (1) for PING (1);
 *   DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE (5) shows a loading state until the original response is edited with
 *   PATCH /webhooks/<application_id>/<interaction_token>/messages/@original; tokens last 15 minutes; EPHEMERAL is 1 << 6.
 * - docs.discord.com/developers/resources/webhook: message content is up to 2000 characters.
 * - docs.discord.com/developers/interactions/application-commands: PUT /applications/<id>/commands overwrites every
 *   global command, with a bot token.
 *
 * Tokens (the interaction's, the bot's) go into a path or a header only. This module never logs, never puts a URL or
 * a fetch error's message in an answer, and checks each token's characters before it goes into a URL.
 */

import { hexToBytes } from "./channels-crypto";
import { field } from "./http";

const API_ORIGIN = "https://discord.com/api/v10";
/*
 * Discord asks every HTTP API client for a User-Agent of the form "DiscordBot ($url, $versionNumber)", and interaction
 * responses have the same header requirements (receiving-and-responding).
 */
const USER_AGENT = "DiscordBot (https://playdeck.co, 1)";
/* Long enough for Discord's slowest normal answer, short enough that a delivery does not hang on it. */
export const DISCORD_TIMEOUT_MS = 10_000;
/*
 * A signed request older or newer than this is refused even with a good signature, so one that was seen once cannot be
 * sent again much later. Discord signs at send time; five minutes is the window Slack documents for the same purpose.
 */
export const MAX_SIGNATURE_AGE_SECONDS = 5 * 60;

/* Matches a Discord snowflake id as JSON carries it: a decimal string, no leading zero, at most 20 digits. */
export const SNOWFLAKE_PATTERN = /^[1-9][0-9]{0,19}$/;
/*
 * Matches an interaction token as it goes into a webhook path: letters, digits, "_", "-" and ".", 20 to 1000
 * characters. Checked so nothing else (a "/", a "?") can ever be put in the path. Guess: Discord's tokens use only
 * these characters; the docs do not give their form, and an interaction whose token does not match is refused and
 * logged as discord_interaction_unreadable.
 */
export const INTERACTION_TOKEN_PATTERN = /^[A-Za-z0-9_.-]{20,1000}$/;
/* Matches a bot token: the base64url parts Discord joins with dots. Checked before it goes into a header. */
const BOT_TOKEN_PATTERN = /^[A-Za-z0-9_.-]{30,200}$/;
/* Matches the application's public key as the Developer Portal shows it: 32 bytes in hex, 64 digits. */
const PUBLIC_KEY_PATTERN = /^[0-9a-fA-F]{64}$/;
/* Matches the X-Signature-Ed25519 header: an Ed25519 signature, 64 bytes in hex. */
const SIGNATURE_PATTERN = /^[0-9a-fA-F]{128}$/;
/* Matches the X-Signature-Timestamp header: Unix seconds as plain digits. */
const TIMESTAMP_PATTERN = /^[0-9]{1,12}$/;

const encoder = new TextEncoder();

export type DiscordReply =
  | { readonly ok: true; readonly status: number }
  | {
      readonly ok: false;
      readonly kind: "refused";
      readonly status: number;
      /** Discord's JSON error code (10015 Unknown Webhook, 50027 Invalid Webhook Token), when it gave one. */
      readonly code: number | null;
      /** How long Discord asked to wait, for a 429. */
      readonly retryAfterMs: number | null;
    }
  | { readonly ok: false; readonly kind: "unavailable"; readonly reason: "timeout" | "network" | "input_invalid" };

/** A link button under an answer: Discord's button component, style Link (5), which carries a url and no custom_id. */
export interface LinkButton {
  readonly label: string;
  readonly url: string;
}

export interface DiscordMessage {
  readonly content: string;
  readonly button: LinkButton | null;
}

/** The two Discord calls. Replaceable, so tests stand in for Discord and nothing leaves the machine. */
export interface DiscordApi {
  editOriginal(applicationId: string, interactionToken: string, message: DiscordMessage): Promise<DiscordReply>;
  putGlobalCommands(applicationId: string, botToken: string, commands: readonly object[]): Promise<DiscordReply>;
}

export const fetchDiscordApi: DiscordApi = {
  async editOriginal(applicationId, interactionToken, message) {
    if (!SNOWFLAKE_PATTERN.test(applicationId) || !INTERACTION_TOKEN_PATTERN.test(interactionToken)) {
      return { ok: false, kind: "unavailable", reason: "input_invalid" };
    }
    const body = {
      content: message.content,
      // An answer is the agent's words about a stranger's question: it never pings anyone, @everyone included.
      allowed_mentions: { parse: [] },
      // An action row (1) holding one button (2) of style Link (5): a url, no custom_id (components/reference).
      components:
        message.button === null
          ? []
          : [{ type: 1, components: [{ type: 2, style: 5, label: message.button.label, url: message.button.url }] }],
    };
    return send("PATCH", `${API_ORIGIN}/webhooks/${applicationId}/${interactionToken}/messages/@original`, body, null);
  },

  async putGlobalCommands(applicationId, botToken, commands) {
    if (!SNOWFLAKE_PATTERN.test(applicationId) || !BOT_TOKEN_PATTERN.test(botToken)) {
      return { ok: false, kind: "unavailable", reason: "input_invalid" };
    }
    return send("PUT", `${API_ORIGIN}/applications/${applicationId}/commands`, commands, `Bot ${botToken}`);
  },
};

async function send(method: string, url: string, body: unknown, authorization: string | null): Promise<DiscordReply> {
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json", "User-Agent": USER_AGENT };
  if (authorization !== null) headers["Authorization"] = authorization;
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: JSON.stringify(body),
      // The URL or the header carries a token; Discord's API does not redirect, so a 3xx is never followed anywhere.
      redirect: "manual",
      signal: AbortSignal.timeout(DISCORD_TIMEOUT_MS),
    });
  } catch (error) {
    // The error's message is never read: a network error can quote the URL, and the URL can hold a token.
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return { ok: false, kind: "unavailable", reason: timedOut ? "timeout" : "network" };
  }
  return readDiscordReply(response);
}

/** What one answer from Discord means. Exported for the tests. */
export async function readDiscordReply(response: Response): Promise<DiscordReply> {
  if (response.ok) {
    await response.body?.cancel();
    return { ok: true, status: response.status };
  }
  const answer = await jsonOrNull(response);
  const code = answer === null ? undefined : field(answer, "code");
  const retryAfterMs = response.status === 429 ? retryAfter(answer, response.headers.get("Retry-After")) : null;
  return { ok: false, kind: "refused", status: response.status, code: typeof code === "number" ? code : null, retryAfterMs };
}

async function jsonOrNull(response: Response): Promise<object | null> {
  let value: unknown;
  try {
    value = await response.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
  return typeof value === "object" && value !== null ? value : null;
}

/* A 429's wait: the JSON's retry_after (seconds, may be fractional), else the Retry-After header (seconds). */
function retryAfter(answer: object | null, header: string | null): number | null {
  const fromBody = answer === null ? undefined : field(answer, "retry_after");
  const seconds = typeof fromBody === "number" ? fromBody : header === null ? Number.NaN : Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : null;
}

// ---- The signature on every interaction ----

let cachedKey: { readonly hex: string; readonly key: Promise<CryptoKey | null> } | null = null;

/**
 * The application's public key as a WebCrypto Ed25519 key, or null when DISCORD_PUBLIC_KEY is missing or is not one
 * (the route then answers 503 not_configured). Imported once per value.
 */
export function discordPublicKey(hex: string | undefined): Promise<CryptoKey | null> {
  if (hex === undefined || !PUBLIC_KEY_PATTERN.test(hex)) return Promise.resolve(null);
  if (cachedKey === null || cachedKey.hex !== hex) cachedKey = { hex, key: importPublicKey(hex) };
  return cachedKey.key;
}

async function importPublicKey(hex: string): Promise<CryptoKey | null> {
  const raw = hexToBytes(hex);
  if (raw === null) return null;
  try {
    return await crypto.subtle.importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]);
  } catch (error) {
    // 32 hex bytes that are not a point on the curve: a mistyped key, which must fail closed rather than verify nothing.
    if (error instanceof Error && error.name === "DataError") return null;
    throw error;
  }
}

/**
 * Whether a request is Discord's: an Ed25519 signature by the application's key over the timestamp header followed by
 * the raw body, exactly as received (interactions/overview, "Security and Authorization"), and a timestamp within
 * MAX_SIGNATURE_AGE_SECONDS of now. Runs on the bytes before anything parses them.
 */
export async function verifyDiscordRequest(
  key: CryptoKey,
  signatureHeader: string | null,
  timestampHeader: string | null,
  body: Uint8Array<ArrayBuffer>,
  nowMs: number,
): Promise<boolean> {
  if (signatureHeader === null || timestampHeader === null) return false;
  if (!SIGNATURE_PATTERN.test(signatureHeader) || !TIMESTAMP_PATTERN.test(timestampHeader)) return false;
  if (Math.abs(nowMs / 1000 - Number(timestampHeader)) > MAX_SIGNATURE_AGE_SECONDS) return false;
  const signature = hexToBytes(signatureHeader);
  if (signature === null) return false;
  const stamp = encoder.encode(timestampHeader);
  const signed = new Uint8Array(stamp.length + body.length);
  signed.set(stamp, 0);
  signed.set(body, stamp.length);
  return crypto.subtle.verify({ name: "Ed25519" }, key, signature, signed);
}
