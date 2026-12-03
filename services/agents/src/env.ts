import type { AgentBody } from "./body";

/** Bindings of playdeck-agents (wrangler.jsonc). Secrets are optional here because a missing one must fail closed. */
export interface Env {
  readonly AGENT_BODY: DurableObjectNamespace<AgentBody>;
  readonly DIRECTORY: D1Database;
  readonly API_URL: string;
  readonly INVITE_ONLY: string;
  /** Comma-separated keys the API may use to call `/internal/*`. Unset or empty: every internal route answers 503. */
  readonly BODY_KEYS?: string;
  /** The body's own key for the API's internal routes; the API accepts it through INTERNAL_SERVICE_KEYS. */
  readonly API_KEY?: string;
}
