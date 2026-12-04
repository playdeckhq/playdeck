/**
 * The Telegram Bot API, as the agents' channels call it (core.telegram.org/bots/api, "Making requests"): an HTTPS
 * POST of JSON to https://api.telegram.org/bot<token>/<method>. The answer is a JSON object whose `ok` says whether it
 * worked; `result` holds the answer, or `description` and, for flood control, `parameters.retry_after` say why not.
 *
 * The token is part of the URL, so this module never logs, never puts the URL or a fetch error's message in an
 * answer, and removes the token from any description Telegram sends back.
 */

export type TelegramReply =
  | { readonly ok: true; readonly result: unknown }
  | {
      readonly ok: false;
      readonly kind: "refused";
      /** The HTTP status Telegram answered with. */
      readonly status: number;
      /** Telegram's own words, at most 200 characters, with no token in them. */
      readonly description: string;
      /** Seconds to wait before asking again, when Telegram's flood control said so. */
      readonly retryAfter: number | null;
    }
  | { readonly ok: false; readonly kind: "unavailable"; readonly reason: "timeout" | "network" | "bad_answer" | "token_invalid" };

/** One Bot API call. Replaceable, so tests stand in for Telegram and nothing leaves the machine. */
export interface TelegramApi {
  call(token: string, method: string, params: Readonly<Record<string, unknown>>): Promise<TelegramReply>;
}

const API_ORIGIN = "https://api.telegram.org";
/*
 * Long enough for Telegram's slowest normal answer, short enough that the owner's request or a delivery does not hang
 * on it. A call that times out is reported as unavailable and may be tried again by whoever asked.
 */
export const TELEGRAM_TIMEOUT_MS = 10_000;
const MAX_DESCRIPTION_CHARS = 200;

/*
 * Matches a bot token as BotFather and getManagedBotToken give it: the bot's numeric id, a colon, then letters, digits,
 * "_" and "-". Checked before the token goes into a URL path, so nothing else can ever be put there.
 */
export const BOT_TOKEN_PATTERN = /^[0-9]{1,20}:[A-Za-z0-9_-]{20,100}$/;
/* Matches a Bot API method name: letters only, as every method in the docs is written. */
const METHOD_PATTERN = /^[A-Za-z]{1,64}$/;

export const fetchTelegramApi: TelegramApi = {
  async call(token, method, params) {
    if (!BOT_TOKEN_PATTERN.test(token) || !METHOD_PATTERN.test(method)) return { ok: false, kind: "unavailable", reason: "token_invalid" };
    let response: Response;
    try {
      response = await fetch(`${API_ORIGIN}/bot${token}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(params),
        // The URL carries the token; Telegram's API never redirects, so a 3xx is never followed anywhere.
        redirect: "manual",
        signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
      });
    } catch (error) {
      // The error's message is never read: a network error can quote the URL, and the URL holds the token.
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      return { ok: false, kind: "unavailable", reason: timedOut ? "timeout" : "network" };
    }
    return readReply(response, token);
  },
};

/** What one answer from the Bot API means. Exported for the tests. */
export async function readReply(response: Response, token: string): Promise<TelegramReply> {
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { ok: false, kind: "unavailable", reason: "bad_answer" };
  }
  if (typeof body !== "object" || body === null) return { ok: false, kind: "unavailable", reason: "bad_answer" };
  if (own(body, "ok") === true && response.ok) return { ok: true, result: own(body, "result") };
  if (own(body, "ok") !== false) return { ok: false, kind: "unavailable", reason: "bad_answer" };
  const described = own(body, "description");
  const description = typeof described === "string" ? described.replaceAll(token, "[token]").slice(0, MAX_DESCRIPTION_CHARS) : "";
  const parameters = own(body, "parameters");
  const retry = typeof parameters === "object" && parameters !== null ? own(parameters, "retry_after") : undefined;
  const retryAfter = typeof retry === "number" && Number.isSafeInteger(retry) && retry >= 0 ? retry : null;
  return { ok: false, kind: "refused", status: response.status, description, retryAfter };
}

/** One own property of a parsed JSON object, never one read through the prototype. */
export function own(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
}

/** A Telegram user or bot, as far as the channels need one. Ids are kept as decimal strings. */
export interface TelegramUser {
  readonly id: string;
  readonly isBot: boolean;
  readonly firstName: string;
  readonly lastName: string | null;
  readonly username: string | null;
}

/** A User object from Telegram, or null when it is not one. */
export function readUser(value: unknown): TelegramUser | null {
  if (typeof value !== "object" || value === null) return null;
  const id = telegramId(own(value, "id"));
  const isBot = own(value, "is_bot");
  const firstName = own(value, "first_name");
  const lastName = own(value, "last_name");
  const username = own(value, "username");
  if (id === null || id.startsWith("-") || typeof isBot !== "boolean" || typeof firstName !== "string") return null;
  return {
    id,
    isBot,
    firstName,
    lastName: typeof lastName === "string" ? lastName : null,
    username: typeof username === "string" ? username : null,
  };
}

/**
 * A Telegram id as a decimal string. Telegram says ids have at most 52 significant bits, so a JavaScript number holds
 * them exactly; anything that is not a safe integer is not an id.
 */
export function telegramId(value: unknown): string | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value !== 0 ? String(value) : null;
}
