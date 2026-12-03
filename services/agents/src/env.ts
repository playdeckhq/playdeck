import type { AgentBody } from "./body";

/** Bindings of playdeck-agents (wrangler.jsonc). Secrets are optional here because a missing one must fail closed. */
export interface Env {
  readonly AGENT_BODY: DurableObjectNamespace<AgentBody>;
  readonly DIRECTORY: D1Database;
  /** Service binding to persona-api, the API. The body reads levels through it and never over the public internet. */
  readonly API: Fetcher;
  readonly INVITE_ONLY: string;
  /** Comma-separated keys the API may use to call `/internal/*`. Unset or empty: every internal route answers 503. */
  readonly BODY_KEYS?: string;
  /** The body's own key for the API's level route; the API takes it through AGENTS_BODY_API_KEYS and nowhere else. */
  readonly API_KEY?: string;
}
