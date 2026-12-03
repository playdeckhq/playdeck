import { parseLevel, type LevelReading } from "./levels";
import { logWarning, shortId } from "./log";

/**
 * Where the body asks for an owner's current level before a wake, a run or a send (plan section 7). The API's
 * `level_of` is the one place that decides; this only reads it.
 */
export interface LevelSource {
  current(userId: string): Promise<LevelReading>;
}

/*
 * Plan section 7 asks for a re-check before every wake, run and send. The hosted API container sleeps when idle and
 * took more than 5 s to answer from asleep (services/agents-s0/RESULTS.md, last section), so a shorter wait would fail
 * the first check after every quiet spell. A check that still times out fails closed, as every failed read does.
 * services/api/agent/power.py sizes its own wait for the chain (_WAIT_FOR_CHAIN_SECONDS) to fit inside this.
 */
export const DEFAULT_TIMEOUT_MS = 15_000;

/*
 * The host of the level route's URL. A service binding sends every request to the bound Worker whatever the host
 * says, so this names nothing on the internet; `.internal` is reserved for private use and never resolves publicly.
 */
const API_ORIGIN = "https://api.internal";

/** What the body needs of the API binding: the `fetch` of a service binding (wrangler.jsonc, `services`). */
export type ApiBinding = Pick<Fetcher, "fetch">;

export interface HttpLevelSourceOptions {
  readonly api: ApiBinding;
  readonly apiKey: string | undefined;
  readonly timeoutMs?: number;
}

/**
 * Reads GET /internal/agents/level?user_id=... from the API over its service binding, with the body's own API key.
 * The full contract is in README.md. Never throws: every failure comes back as `{ ok: false }`, and `decide` treats
 * that as fail closed.
 */
export class HttpLevelSource implements LevelSource {
  readonly #api: ApiBinding;
  readonly #apiKey: string | undefined;
  readonly #timeoutMs: number;

  constructor(options: HttpLevelSourceOptions) {
    this.#api = options.api;
    this.#apiKey = options.apiKey;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async current(userId: string): Promise<LevelReading> {
    const reading = await this.#read(userId);
    if (!reading.ok) logWarning("level_recheck_failed", { user: shortId(userId), reason: reading.reason });
    return reading;
  }

  async #read(userId: string): Promise<LevelReading> {
    if (this.#apiKey === undefined || this.#apiKey.length === 0) return { ok: false, reason: "no_api_key" };
    const url = new URL("/internal/agents/level", API_ORIGIN);
    url.searchParams.set("user_id", userId);

    let response: Response;
    try {
      response = await this.#api.fetch(url.toString(), {
        method: "GET",
        headers: { Authorization: `Bearer ${this.#apiKey}`, Accept: "application/json" },
        // A redirect would carry the key to wherever it points; the contract has none, so any 3xx is a failure.
        redirect: "manual",
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      return { ok: false, reason: timedOut ? "timeout" : "network", cause: error };
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      return { ok: false, reason: `status_${response.status}` };
    }
    return parseReading(response, userId);
  }
}

async function parseReading(response: Response, userId: string): Promise<LevelReading> {
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    return { ok: false, reason: "bad_body", cause: error };
  }
  if (typeof body !== "object" || body === null || !("level" in body)) return { ok: false, reason: "bad_body" };
  // The answer must name the user asked about, so a mixed-up reply never hands one owner's level to another. The
  // API echoes the id in the form it keeps (lower-case UUID), which is the form it sent at create and the body stored.
  if (!("user_id" in body)) return { ok: false, reason: "no_user_id" };
  if (body.user_id !== userId) return { ok: false, reason: "wrong_user" };
  const level = parseLevel(body.level);
  if (level === null) return { ok: false, reason: "bad_level" };
  return { ok: true, level };
}
