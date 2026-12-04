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
import { getKnownSenders, getMail, listMail, putKnownSenders, sendMail, setMailState } from "./mail-handlers";
import { createSchedule, deleteSchedule, listSchedules } from "./schedules-handlers";
import { discordHandlers } from "./discord";
import { slackHandlers } from "./slack";
import { telegramHandlers } from "./telegram";

type Method = "GET" | "POST" | "PUT" | "DELETE";

/**
 * public: anyone; read-only, except the channel webhooks (two for Telegram, Discord's interactions, Slack's events),
 * which check their own secret or signature before reading anything, and Slack's OAuth callback, which does nothing
 * without the single-use state its owner was given.
 * internal: the API only, with a BODY_KEYS key.
 */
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
  // The agent's mailbox (S4, plan 4.6). Mail arrives through the email() handler (src/mail-in.ts), never a route.
  route("GET", "/internal/agents/:name/mail", "internal", "list_mail", listMail),
  route("POST", "/internal/agents/:name/mail/send", "internal", "send_mail", sendMail),
  route("GET", "/internal/agents/:name/mail/known-senders", "internal", "get_known_senders", getKnownSenders),
  route("PUT", "/internal/agents/:name/mail/known-senders", "internal", "put_known_senders", putKnownSenders),
  // After known-senders: the first route that matches answers, and ":id" would match "known-senders" too.
  route("GET", "/internal/agents/:name/mail/:id", "internal", "get_mail", getMail),
  route("POST", "/internal/agents/:name/mail/:id/state", "internal", "set_mail_state", setMailState),
  // The agent's own Telegram bot (S6, plan 4.10), kept by AgentChannels (src/channels.ts, src/telegram.ts).
  route("GET", "/internal/agents/:name/telegram", "internal", "telegram_status", telegramHandlers.telegramStatus),
  route("POST", "/internal/agents/:name/telegram/link", "internal", "telegram_link", telegramHandlers.telegramLink),
  route("DELETE", "/internal/agents/:name/telegram", "internal", "telegram_unlink", telegramHandlers.telegramUnlink),
  route("POST", "/internal/agents/:name/telegram/deliver", "internal", "telegram_deliver", telegramHandlers.telegramDeliver),
  route("POST", "/internal/telegram/manager/webhook", "internal", "telegram_manager_setup", telegramHandlers.telegramManagerSetup),
  route("POST", "/tg/:name", "public", "telegram_webhook", telegramHandlers.telegramWebhook),
  route("POST", "/tg-manager", "public", "telegram_manager_webhook", telegramHandlers.telegramManagerWebhook),
  // Discord and Slack for every agent (S10, plan 4.10), kept by the same AgentChannels (src/discord.ts, src/slack.ts).
  route("GET", "/internal/agents/:name/discord", "internal", "discord_status", discordHandlers.discordStatus),
  route("POST", "/internal/agents/:name/discord/deliver", "internal", "discord_deliver", discordHandlers.discordDeliver),
  route("POST", "/internal/discord/commands", "internal", "discord_commands", discordHandlers.discordCommands),
  route("POST", "/discord/interactions", "public", "discord_interactions", discordHandlers.discordInteractions),
  route("GET", "/internal/agents/:name/slack", "internal", "slack_status", slackHandlers.slackStatus),
  route("POST", "/internal/agents/:name/slack/link", "internal", "slack_link", slackHandlers.slackLink),
  route("DELETE", "/internal/agents/:name/slack", "internal", "slack_unlink", slackHandlers.slackUnlink),
  route("POST", "/internal/agents/:name/slack/deliver", "internal", "slack_deliver", slackHandlers.slackDeliver),
  route("GET", "/slack/oauth/callback", "public", "slack_oauth_callback", slackHandlers.slackCallback),
  route("POST", "/slack/events", "public", "slack_events", slackHandlers.slackEvents),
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
