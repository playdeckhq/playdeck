import { getAgentByName } from "agents";
import { WorkerEntrypoint } from "cloudflare:workers";
import type { AgentBody } from "./body";
import type { Env } from "./env";
import { describeError, logError, logInfo } from "./log";
import { isWellFormedName } from "./names";
import { normalizeHost, refuseInEveryMode } from "./network";

/** Set by AgentComputer when it registers the handler; code in the container cannot change it. */
export interface OutboundProps {
  readonly agent: string;
}

/** What the handler tells the body about one request. The body decides with its own mode, level and caps. */
export interface OutboundSummary {
  readonly method: string;
  readonly url: string;
  readonly contentType: string | null;
}

/** A header the body adds from the agent's own stored keys, outside the computer. */
export interface InjectedHeader {
  readonly name: string;
  readonly value: string;
}

export type OutboundAdmission =
  | { readonly allowed: true; readonly inject: InjectedHeader | null }
  | { readonly allowed: false; readonly status: 403 | 429; readonly reason: string; readonly retryAfterSeconds?: number };

export interface OutboundDeps {
  /** Asks the agent's body; it counts the request against the daily cap when it lets it through. */
  admit(agent: string, summary: OutboundSummary): Promise<OutboundAdmission>;
  /** Sends the request on. Production: the Workers `fetch`. */
  forward(request: Request): Promise<Response>;
}

function refusal(status: number, reason: string, retryAfterSeconds?: number): Response {
  const headers = new Headers({ "content-type": "text/plain; charset=utf-8" });
  if (retryAfterSeconds !== undefined) headers.set("Retry-After", String(retryAfterSeconds));
  return new Response(`outbound refused: ${reason}\n`, { status, headers });
}

/** Host and method only: a full URL can carry tokens in its query, and nothing from the container is logged whole. */
function logRefused(agent: string, method: string, url: URL, reason: string): void {
  logInfo("outbound_refused", { agent, method, host: normalizeHost(url.hostname), reason });
}

/**
 * Decides and sends one request leaving an agent's computer. Refusals in every mode (protocol, private ranges, our own
 * zones, wallet hosts) are decided here without a call; everything else is decided by the body, which also counts what
 * it lets through. The real URL is checked, never only the TLS name: the URL comes from the Host header, which the
 * container controls (containers/configuration/outbound-traffic).
 */
export async function handleOutbound(request: Request, agent: unknown, deps: OutboundDeps): Promise<Response> {
  // Props come only from AgentComputer's registration; anything else is a broken route.
  if (typeof agent !== "string" || !isWellFormedName(agent)) return refusal(403, "no agent on this route");
  if (!URL.canParse(request.url)) return refusal(403, "unparseable URL");
  const url = new URL(request.url);
  const everyMode = refuseInEveryMode(url);
  if (everyMode !== null && !everyMode.allowed) {
    logRefused(agent, request.method, url, everyMode.reason);
    return refusal(403, everyMode.reason);
  }

  let admission: OutboundAdmission;
  try {
    admission = await deps.admit(agent, {
      method: request.method,
      url: url.href,
      contentType: request.headers.get("content-type"),
    });
  } catch (error) {
    // Fail closed: without the body's answer nothing leaves.
    logError("outbound_admit_failed", error, { agent });
    return refusal(503, "the agent's body did not answer");
  }
  if (!admission.allowed) {
    logRefused(agent, request.method, url, admission.reason);
    return refusal(admission.status, admission.reason, admission.retryAfterSeconds);
  }

  // "manual" hands every redirect back to the container, which asks again through this handler, so an added header
  // never follows a redirect to another host.
  const upstream = new Request(new Request(url, request), { redirect: "manual" });
  // HTTPS only, so a key never crosses the Internet in plain text. The body already holds to this; it is checked again
  // here because this is where the key is added.
  if (admission.inject !== null && url.protocol === "https:") upstream.headers.set(admission.inject.name, admission.inject.value);
  try {
    return await deps.forward(upstream);
  } catch (error) {
    logError("outbound_failed", error, { agent, host: normalizeHost(url.hostname) });
    return new Response(`outbound fetch failed: ${describeError(error)}\n`, { status: 502 });
  }
}

/**
 * The one catch-all handler for HTTP and HTTPS leaving an agent computer. It runs in the Workers runtime, outside the
 * container, so the keys it adds are never inside the computer (measured: services/agents-s0/RESULTS.md rows 38-40).
 */
export class Outbound extends WorkerEntrypoint<Env, OutboundProps> {
  override async fetch(request: Request): Promise<Response> {
    return handleOutbound(request, this.ctx.props.agent, {
      admit: async (agent, summary) => (await getAgentByName<Env, AgentBody>(this.env.AGENT_BODY, agent)).admitOutbound(summary),
      forward: (upstream) => fetch(upstream),
    });
  }
}
