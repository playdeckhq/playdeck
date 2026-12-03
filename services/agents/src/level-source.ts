import { parseLevel, type LevelReading } from "./levels";
import { logWarning, shortId } from "./log";

/**
 * Where the body asks for an owner's current level before a wake, a run or a send (plan section 7). The API's
 * `level_of` is the one place that decides; this only reads it.
 */
export interface LevelSource {
  current(userId: string): Promise<LevelReading>;
}

/* Plan section 7 asks for a re-check before every wake, run and send; 3 s keeps a stalled API from holding one up. */
const DEFAULT_TIMEOUT_MS = 3000;

export interface HttpLevelSourceOptions {
  readonly apiUrl: string;
  readonly apiKey: string | undefined;
  readonly timeoutMs?: number;
  readonly fetcher?: typeof fetch;
}

/**
 * Reads GET {API_URL}/internal/agents/level?user_id=... with the body's own API key. The full contract is in
 * README.md. Never throws: every failure comes back as `{ ok: false }`, and `decide` treats that as fail closed.
 */
export class HttpLevelSource implements LevelSource {
  readonly #apiUrl: string;
  readonly #apiKey: string | undefined;
  readonly #timeoutMs: number;
  readonly #fetcher: typeof fetch;

  constructor(options: HttpLevelSourceOptions) {
    this.#apiUrl = options.apiUrl;
    this.#apiKey = options.apiKey;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#fetcher = options.fetcher ?? ((input, init) => fetch(input, init));
  }

  async current(userId: string): Promise<LevelReading> {
    const reading = await this.#read(userId);
    if (!reading.ok) logWarning("level_recheck_failed", { user: shortId(userId), reason: reading.reason });
    return reading;
  }

  async #read(userId: string): Promise<LevelReading> {
    if (this.#apiKey === undefined || this.#apiKey.length === 0) return { ok: false, reason: "no_api_key" };
    let url: URL;
    try {
      url = new URL("/internal/agents/level", this.#apiUrl);
    } catch (error) {
      return { ok: false, reason: "bad_api_url", cause: error };
    }
    url.searchParams.set("user_id", userId);

    let response: Response;
    try {
      response = await this.#fetcher(url.toString(), {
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
  // An answer that names a user must name the one asked about, so a mixed-up reply never hands one owner's level to
  // another. The API's route (services/api/api/agent_body.py) answers {"level"} alone today, so the echo is optional.
  if ("user_id" in body && body.user_id !== userId) return { ok: false, reason: "wrong_user" };
  const level = parseLevel(body.level);
  if (level === null) return { ok: false, reason: "bad_level" };
  return { ok: true, level };
}
