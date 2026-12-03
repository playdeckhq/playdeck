import {
  addInviteRoute,
  addUsage,
  createAgent,
  getAgent,
  getAgentByUser,
  health,
  publicAgent,
  removeInviteRoute,
  resumeAgent,
  setLevel,
  stopAgent,
  type Handler,
} from "./handlers";

type Method = "GET" | "POST" | "DELETE";

/** public: anyone, read-only. internal: the API only, with a BODY_KEYS key. */
export type Access = "public" | "internal";

export interface Route {
  readonly method: Method;
  readonly path: string;
  readonly access: Access;
  readonly name: string;
  readonly handle: Handler;
  readonly pattern: URLPattern;
}

function route(method: Method, path: string, access: Access, name: string, handle: Handler): Route {
  return { method, path, access, name, handle, pattern: new URLPattern({ pathname: path }) };
}

/**
 * THE route table (plan section 4.3). Every path the Worker answers is listed here; anything else, including a listed
 * path with another method, is an empty 404. The Agents SDK's default `/agents/*` routes are deliberately not mounted:
 * a body is reached only through these routes, over RPC, by its agent name.
 */
export const ROUTES: readonly Route[] = [
  route("GET", "/health", "public", "health", health),
  route("POST", "/internal/agents", "internal", "create_agent", createAgent),
  route("GET", "/internal/agents/:name", "internal", "get_agent", getAgent),
  route("GET", "/internal/agents/by-user/:user_id", "internal", "get_agent_by_user", getAgentByUser),
  route("POST", "/internal/agents/:name/level", "internal", "set_level", setLevel),
  route("POST", "/internal/agents/:name/stop", "internal", "stop_agent", stopAgent),
  route("POST", "/internal/agents/:name/resume", "internal", "resume_agent", resumeAgent),
  route("POST", "/internal/agents/:name/caps/:kind", "internal", "add_usage", addUsage),
  route("POST", "/internal/invites", "internal", "add_invite", addInviteRoute),
  route("DELETE", "/internal/invites/:user_id", "internal", "remove_invite", removeInviteRoute),
  route("GET", "/a/:name", "public", "public_agent", publicAgent),
];

export interface RouteMatch {
  readonly route: Route;
  readonly params: Readonly<Record<string, string>>;
}

export function matchRoute(method: string, pathname: string): RouteMatch | null {
  for (const candidate of ROUTES) {
    if (candidate.method !== method) continue;
    const result = candidate.pattern.exec({ pathname });
    if (result === null) continue;
    const params: Record<string, string> = {};
    for (const [key, value] of Object.entries(result.pathname.groups)) {
      if (value !== undefined) params[key] = value;
    }
    return { route: candidate, params };
  }
  return null;
}
