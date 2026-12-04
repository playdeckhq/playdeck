import { getAgentByName } from "agents";
import type { AgentBody, InitResult } from "./body";
import { parseCapKind, secondsUntilNextUtcDay } from "./caps";
import {
  addInvite,
  claimName,
  findByName,
  findLiveByUser,
  isInvited,
  markActive,
  markOff,
  releaseClaim,
  removeInvite,
  type DirectoryEntry,
} from "./directory";
import type { Env } from "./env";
import { field, json, notFound, readJsonObject, refuse } from "./http";
import { parseLevel } from "./levels";
import { logError, logInfo, logWarning, shortId } from "./log";
import { checkName, isWellFormedName } from "./names";
import { forgetDiscordOfOffAgent } from "./discord";
import { removeSlackOfOffAgent } from "./slack";
import { removeBotOfOffAgent } from "./telegram";

export interface RouteContext {
  readonly request: Request;
  readonly env: Env;
  readonly params: Readonly<Record<string, string>>;
  readonly now: number;
}

export type Handler = (context: RouteContext) => Promise<Response>;

/*
 * Matches a user id: a letter or digit, then up to 63 letters, digits, "_" or "-". The API's ids are Supabase UUIDs;
 * this accepts those and refuses anything that could smuggle separators or whitespace into a query or a log line.
 */
const USER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function checkUserId(value: unknown): string | null {
  return typeof value === "string" && USER_ID_PATTERN.test(value) ? value : null;
}

/* A note on an invite is for people reading the list; 200 characters is a sentence, not a document. */
const MAX_NOTE_LENGTH = 200;

/** Only the exact string "false" turns the invite list off, so a typo in the setting keeps it on. */
function isInviteOnly(env: Env): boolean {
  return env.INVITE_ONLY !== "false";
}

function iso(now: number): string {
  return new Date(now).toISOString();
}

export async function bodyOf(env: Env, name: string): Promise<DurableObjectStub<AgentBody>> {
  return getAgentByName<Env, AgentBody>(env.AGENT_BODY, name);
}

/** The directory row for the `:name` in the path, or null for a name that is malformed or unknown. */
export async function entryFor(context: RouteContext): Promise<DirectoryEntry | null> {
  const name = context.params["name"];
  if (name === undefined || !isWellFormedName(name)) return null;
  return findByName(context.env.DIRECTORY, name);
}

export const health: Handler = async () => json(200, { ok: true });

export const createAgent: Handler = async (context) => {
  const { env, now } = context;
  const parsed = await readJsonObject(context.request);
  if (!parsed.ok) return parsed.response;
  const userId = checkUserId(field(parsed.value, "user_id"));
  if (userId === null) return refuse(400, "user_id_invalid");
  const name = checkName(field(parsed.value, "name"));
  if (!name.ok) return refuse(400, name.reason);
  const level = parseLevel(field(parsed.value, "level"));
  if (level === null) return refuse(400, "level_invalid");
  // No agent without a verified owner (plan section 7). The API sends what level_of returned; visitor and off get none.
  if (level !== "verified" && level !== "facts") return refuse(403, "level_refused");
  if (isInviteOnly(env) && !(await isInvited(env.DIRECTORY, userId))) return refuse(403, "not_invited");

  const claim = await claimName(env.DIRECTORY, name.name, userId, iso(now));
  if (claim.kind === "name_taken") return refuse(409, "name_taken");
  if (claim.kind === "user_has_agent") return refuse(409, "user_has_agent", { name: claim.name });

  let init: InitResult;
  try {
    init = await (await bodyOf(env, name.name)).init({ name: name.name, userId, level, now });
  } catch (error) {
    // The claim stays as 'creating'; the same create sent again carries on from it (Claim "resume").
    logError("create_body_unavailable", error, { name: name.name, user: shortId(userId) });
    return refuse(503, "body_unavailable");
  }
  if (!init.ok) {
    // A body that belongs to someone else or is off for good keeps its name; only this request's own claim goes.
    if (claim.kind === "claimed") await releaseClaim(env.DIRECTORY, name.name, userId);
    logWarning("create_refused_by_body", { name: name.name, user: shortId(userId), reason: init.reason });
    return refuse(409, "name_taken");
  }
  await markActive(env.DIRECTORY, name.name, iso(now));
  logInfo("agent_created", { name: name.name, user: shortId(userId), level });
  return json(201, { name: name.name, state: "active", level });
};

export const getAgent: Handler = async (context) => {
  const entry = await entryFor(context);
  return entry === null ? notFound() : describe(entry, context);
};

/**
 * The same answer as GET /internal/agents/:name, for the owner's live agent: the API asks this to act on "my agent"
 * (services/api/agent/body_client.py reads `name` from it). An owner whose agents are all off has no live agent: 404.
 */
export const getAgentByUser: Handler = async (context) => {
  const userId = checkUserId(context.params["user_id"]);
  if (userId === null) return notFound();
  const entry = await findLiveByUser(context.env.DIRECTORY, userId);
  return entry === null ? notFound() : describe(entry, context);
};

async function describe(entry: DirectoryEntry, context: RouteContext): Promise<Response> {
  if (entry.state === "creating") return json(200, { name: entry.name, state: "creating" });
  const view = await (await bodyOf(context.env, entry.name)).view(context.now);
  if (view === null) {
    logError("body_missing", new Error("directory row without a body"), { name: entry.name });
    return refuse(500, "body_missing");
  }
  const state = view.off || entry.state === "off" ? "off" : view.stopped ? "stopped" : "active";
  return json(200, {
    name: entry.name,
    state,
    level: view.level,
    stopped: view.stopped,
    capsDay: view.capsDay,
    caps: view.caps,
  });
}

/*
 * A 'creating' row still goes on to the body for a level, Stop now and resume. A create that failed after the body's
 * init leaves a live body behind a 'creating' row, and the API tells the body of a revoke once only, so refusing
 * here would leave that body live. Only createAgent sets a body up, after claiming its row, so a body behind a
 * 'creating' row is that row's owner's. While nothing is set up, the body answers "missing": 409 not_ready.
 */
export const setLevel: Handler = async (context) => {
  const { env, now } = context;
  const entry = await entryFor(context);
  if (entry === null) return notFound();
  const parsed = await readJsonObject(context.request);
  if (!parsed.ok) return parsed.response;
  const level = parseLevel(field(parsed.value, "level"));
  if (level === null) return refuse(400, "level_invalid");
  if (entry.state === "off" && level !== "off") return refuse(410, "off");
  if (entry.state === "creating" && level === "off") return switchOffUnfinished(entry, context);

  const result = await (await bodyOf(env, entry.name)).setLevel(level, now);
  if (!result.ok) return result.reason === "off" ? refuse(410, "off") : refuse(409, "not_ready");
  // The body went off first, so it refuses everything even if this directory write fails; a retry is safe.
  if (level === "off") {
    await markOff(env.DIRECTORY, entry.name, iso(now));
    await removeTelegramBot(env, entry.name);
    await removeOtherChannels(env, entry.name);
  }
  return json(200, { name: entry.name, level: result.level });
};

/**
 * Off for a 'creating' row. Also when nothing is set up yet: the body is then set up already off, so a create still
 * running is refused at its init. As above, the body goes off before the directory says off.
 */
async function switchOffUnfinished(entry: DirectoryEntry, context: RouteContext): Promise<Response> {
  const owner = { name: entry.name, userId: entry.userId };
  const result = await (await bodyOf(context.env, entry.name)).switchOffUnfinished(owner, context.now);
  if (!result.ok) {
    // Only a directory that lost or changed rows pairs a claim with another owner's body (createAgent removes its
    // claim when its init is refused that way). Someone else's agent is never switched off from here.
    logWarning("off_refused_by_body", { name: entry.name, user: shortId(entry.userId), reason: result.reason });
    return refuse(409, "not_ready");
  }
  await markOff(context.env.DIRECTORY, entry.name, iso(context.now));
  await removeTelegramBot(context.env, entry.name);
  await removeOtherChannels(context.env, entry.name);
  return json(200, { name: entry.name, level: "off" });
}

/** Off is for good, so the agent's Telegram bot goes now. A failure here is logged: the bot's next update removes it. */
async function removeTelegramBot(env: Env, name: string): Promise<void> {
  try {
    if (await removeBotOfOffAgent(env, name)) logInfo("telegram_bot_removed_off", { name });
  } catch (error) {
    logWarning("telegram_bot_not_removed_off", { name, reason: error instanceof Error ? error.name : "unknown" });
  }
}

/** Likewise the agent's open Discord questions and its Slack install. Failures are logged: the next event there removes them. */
async function removeOtherChannels(env: Env, name: string): Promise<void> {
  try {
    const forgotten = await forgetDiscordOfOffAgent(env, name);
    if (forgotten > 0) logInfo("discord_questions_removed_off", { name, count: forgotten });
  } catch (error) {
    logWarning("discord_questions_not_removed_off", { name, reason: error instanceof Error ? error.name : "unknown" });
  }
  try {
    if (await removeSlackOfOffAgent(env, name)) logInfo("slack_install_removed_off", { name });
  } catch (error) {
    logWarning("slack_install_not_removed_off", { name, reason: error instanceof Error ? error.name : "unknown" });
  }
}

function switchStopped(stopped: boolean): Handler {
  return async (context) => {
    const entry = await entryFor(context);
    if (entry === null) return notFound();
    if (entry.state === "off") return refuse(410, "off");
    const result = await (await bodyOf(context.env, entry.name)).setStopped(stopped, context.now);
    if (!result.ok) return result.reason === "off" ? refuse(410, "off") : refuse(409, "not_ready");
    return json(200, { name: entry.name, stopped: result.stopped });
  };
}

export const stopAgent = switchStopped(true);
export const resumeAgent = switchStopped(false);

export const addUsage: Handler = async (context) => {
  const kind = parseCapKind(context.params["kind"] ?? "");
  if (kind === null) return notFound();
  const entry = await entryFor(context);
  if (entry === null) return notFound();
  if (entry.state === "creating") return refuse(409, "not_ready");
  if (entry.state === "off") return refuse(410, "off");
  const parsed = await readJsonObject(context.request);
  if (!parsed.ok) return parsed.response;
  const amount = field(parsed.value, "amount");
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 1) return refuse(400, "amount_invalid");

  const result = await (await bodyOf(context.env, entry.name)).addUsage(kind, amount, context.now);
  if (result.ok) {
    const { day, used, cap, remaining } = result;
    return json(200, { name: entry.name, kind, day, used, cap, remaining });
  }
  switch (result.reason) {
    case "cap": {
      const { day, used, cap, remaining } = result;
      const retryAfter = String(secondsUntilNextUtcDay(context.now));
      return refuse(429, "cap", { name: entry.name, kind, day, used, cap, remaining }, { "Retry-After": retryAfter });
    }
    case "off":
      return refuse(410, "off");
    case "stopped":
      return refuse(423, "stopped");
    case "level":
      return refuse(403, "level");
    case "missing":
      return refuse(409, "not_ready");
  }
};

export const addInviteRoute: Handler = async (context) => {
  const parsed = await readJsonObject(context.request);
  if (!parsed.ok) return parsed.response;
  const userId = checkUserId(field(parsed.value, "user_id"));
  if (userId === null) return refuse(400, "user_id_invalid");
  const note = field(parsed.value, "note") ?? null;
  if (note !== null && (typeof note !== "string" || note.length > MAX_NOTE_LENGTH)) return refuse(400, "note_invalid");
  await addInvite(context.env.DIRECTORY, userId, note, iso(context.now));
  logInfo("invite_added", { user: shortId(userId) });
  return json(200, { invited: true });
};

export const removeInviteRoute: Handler = async (context) => {
  const userId = checkUserId(context.params["user_id"]);
  if (userId === null) return refuse(400, "user_id_invalid");
  const removed = await removeInvite(context.env.DIRECTORY, userId);
  if (removed) logInfo("invite_removed", { user: shortId(userId) });
  return json(200, { removed });
};

/* Short, so a stop or a switch-off shows on the public page within seconds; the page has live chain checks in S4. */
const PUBLIC_CACHE_CONTROL = "public, max-age=15";

/**
 * GET /a/:name: who the agent is, read-only. Sets no cookie, takes no sign-in. Unknown, half-made and off agents get
 * the same empty 404, so the page never says why.
 */
export const publicAgent: Handler = async (context) => {
  const entry = await entryFor(context);
  if (entry === null || entry.state !== "active") return notFound();
  const view = await (await bodyOf(context.env, entry.name)).view(context.now);
  if (view === null || view.off) return notFound();
  return json(200, { name: entry.name, state: view.stopped ? "stopped" : "active", level: view.level }, PUBLIC_CACHE_CONTROL);
};
