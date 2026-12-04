import { bearerToken, matchesAnyKey, parseBodyKeys } from "./auth";
import type { Env } from "./env";
import { notFound, refuse } from "./http";
import { logError, logWarning } from "./log";
import { handleIncomingMail } from "./mail-in";
import { isOwnHost, servePageForHost } from "./page";
import { matchRoute } from "./routes";

export { AgentBody } from "./body";
export { AgentComputer } from "./computer";
export { AgentBrowser } from "./browser";
export { AgentChannels } from "./channels";
// Reached only through ctx.exports, by the computer's outbound intercept; no route leads to it.
export { Outbound } from "./outbound";
// DirectoryBackup moves archives through this entrypoint; it must be a main-module export and must never be routed to
// from HTTP (sandbox/reference/directory-backups, Requirements). The route table below never names it.
export { DirectoryBackupGateway } from "@cloudflare/sandbox";

/**
 * The API's key check for `/internal/*`. Fails closed: with no usable key configured every internal route answers 503,
 * never an open door.
 */
async function refuseUnlessApi(request: Request, env: Env): Promise<Response | null> {
  const { keys, ignored } = parseBodyKeys(env.BODY_KEYS);
  if (ignored > 0) logWarning("body_keys_ignored", { count: ignored });
  if (keys.length === 0) return refuse(503, "not_configured");
  const token = bearerToken(request.headers.get("Authorization"));
  if (token === null || !(await matchesAnyKey(token, keys))) {
    return refuse(401, "unauthorized", {}, { "WWW-Authenticate": "Bearer" });
  }
  return null;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // Our own hosts under the agent domain belong to other Workers and the site. If the wildcard route ever brings one
    // here, it goes on to its own origin exactly as it came; nothing of this Worker answers for it.
    if (isOwnHost(new URL(request.url).hostname, env.AGENT_DOMAIN)) return fetch(request);
    // <name>.<AGENT_DOMAIN> is only ever an agent's page, never the route table; its promise never rejects.
    const hostPage = servePageForHost(request, env);
    if (hostPage !== null) return hostPage;
    const match = matchRoute(request.method, new URL(request.url).pathname);
    if (match === null) return notFound();
    if (match.route.access === "internal") {
      const refusal = await refuseUnlessApi(request, env);
      if (refusal !== null) return refusal;
    }
    try {
      return await match.route.handle({ request, env, params: match.params, now: Date.now() });
    } catch (error) {
      logError("route_failed", error, { route: match.route.name });
      return refuse(500, "internal");
    }
  },

  /**
   * Mail to an agent's address (plan 4.6), from its Email Routing rule. A refusal is answered inside; an error that
   * reaches here is one that can pass (the directory or the body not answering), so it is thrown on and the sending
   * server tries again later.
   */
  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    try {
      await handleIncomingMail(message, env);
    } catch (error) {
      logError("mail_in_failed", error);
      throw error;
    }
  },
} satisfies ExportedHandler<Env>;
