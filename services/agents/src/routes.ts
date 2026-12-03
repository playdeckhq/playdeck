import {
  computerExec,
  computerMode,
  computerSave,
  computerSessions,
  computerStatus,
  computerStop,
} from "./computer-handlers";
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
import { browserAct, browserClose, browserHandoff, browserOpen } from "./browser-handlers";
import { publicPage } from "./page";
import { createSchedule, deleteSchedule, listSchedules } from "./schedules-handlers";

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
  // The agent's computer (S2). Reached only through its body, which guards every call; never from a public route.
  route("POST", "/internal/agents/:name/computer/exec", "internal", "computer_exec", computerExec),
  route("GET", "/internal/agents/:name/computer/status", "internal", "computer_status", computerStatus),
  route("POST", "/internal/agents/:name/computer/save", "internal", "computer_save", computerSave),
  route("POST", "/internal/agents/:name/computer/stop", "internal", "computer_stop", computerStop),
  route("POST", "/internal/agents/:name/computer/mode", "internal", "computer_mode", computerMode),
  route("GET", "/internal/agents/:name/computer/sessions", "internal", "computer_sessions", computerSessions),
  // The owner's schedules (S9). A due schedule wakes the brain through the API, never the computer.
  route("POST", "/internal/agents/:name/schedules", "internal", "create_schedule", createSchedule),
  route("GET", "/internal/agents/:name/schedules", "internal", "list_schedules", listSchedules),
  route("DELETE", "/internal/agents/:name/schedules/:id", "internal", "delete_schedule", deleteSchedule),
  // The agent's remote browser (S8, plan 4.7). Every call but close passes its body's guard("browser") first.
  route("POST", "/internal/agents/:name/browser/open", "internal", "browser_open", browserOpen),
  route("POST", "/internal/agents/:name/browser/act", "internal", "browser_act", browserAct),
  route("GET", "/internal/agents/:name/browser/handoff", "internal", "browser_handoff", browserHandoff),
  route("POST", "/internal/agents/:name/browser/close", "internal", "browser_close", browserClose),
  route("POST", "/internal/invites", "internal", "add_invite", addInviteRoute),
  route("DELETE", "/internal/invites/:user_id", "internal", "remove_invite", removeInviteRoute),
  route("GET", "/a/:name", "public", "public_agent", publicAgent),
  route("GET", "/p/:name", "public", "public_page", publicPage),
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
