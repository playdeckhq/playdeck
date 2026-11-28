/**
 * Outside tools: MCP servers an owner brought in, whose tools their persona uses after the owner approves each call
 * (services/api/api/brought_servers.py). Who stands behind a server is read before anything is sent to it. A server
 * that asks for a sign-in gets the owner's sign-in to it, made here and kept on Playdeck's server; the app never
 * holds a token.
 */
import { apiDelete, apiGet, apiPatch, apiPost, apiPut, invalidate } from "./api";
import { CHAIN_UI } from "./chainUi";
import { ownerLabel } from "./owner-words";

export { ccdOf } from "./gates";

export type StandingLevel = "concordium" | "signed_card" | "domain";

/** What Concordium's Agent Registry says about the agent behind a server, read from the contract. */
export interface ConcordiumFacts {
  badge: string | null;
  token_id: string;
  owner_account: string | null;
  status: string | null;
  card_hash: string | null;
  agent_uri: string | null;
}

export interface Standing {
  level: StandingLevel;
  summary: string;
  concordium: ConcordiumFacts | null;
  /** What is known only on someone else's word, each line saying whose. */
  asserted: string[];
  /** A claim to a Concordium agent that did not hold, or a registry that did not answer. */
  warning: string | null;
}

export interface OutsideTool {
  name: string;
  title: string | null;
  description: string;
}

export type SignInStatus = "needs_sign_in" | "signed_in" | "sign_in_again";

/** Where the owner's sign-in to a server stands. It holds no token, secret or state. */
export interface SignIn {
  status: SignInStatus;
  /** The host the owner signs in at. */
  at: string | null;
  scope: string | null;
  /** The sign-in server does not let Playdeck register itself, so the owner pastes a client id from it. */
  needs_client: boolean;
  pasted_client_id: string | null;
  /** Why the owner has to sign in again, or why the last sign-in did not finish. */
  reason: string | null;
  signed_in_at: string | null;
}

export interface OutsideServer {
  id: string;
  url: string;
  host: string;
  name: string;
  title: string | null;
  server_version: string | null;
  protocol_version: string;
  tools: OutsideTool[];
  standing: Standing;
  rule: "ask";
  /** Millionths of a CCD as a whole-number string: an amount never passes through a JS number. */
  spend_limit_micro_ccd: string;
  enabled: boolean;
  checked_at: string | null;
  created_at: string | null;
  /** Null for a server that never asked for a sign-in. */
  sign_in: SignIn | null;
}

export type CallOutcome = "pending" | "done" | "failed" | "refused" | "declined" | "expired";

export interface OutsideCall {
  approval_id: string;
  at: string | null;
  tool: string | null;
  /** The arguments exactly as they were shown and sent. */
  arguments_json: string | null;
  arguments_sha256: string | null;
  status: string;
  outcome: CallOutcome;
  answer: string | null;
  reason: string | null;
}

export const LEVEL_WORDS: Record<StandingLevel, string> = {
  concordium: ownerLabel(),
  signed_card: CHAIN_UI ? "Signed card, no verified owner" : "Signed card",
  domain: "Only the domain",
};

export const SIGN_IN_WORDS: Record<SignInStatus, string> = {
  needs_sign_in: "Needs sign-in",
  signed_in: "Signed in",
  sign_in_again: "Sign in again",
};

export const OUTCOME_WORDS: Record<CallOutcome, string> = {
  pending: "Needs you",
  done: "Done",
  failed: "Did not go through",
  refused: "Turned down by your rule",
  declined: "You declined",
  expired: "Expired",
};

const SERVERS = "/api/brought-servers/";

export function checkServer(url: string): Promise<{ url: string; standing: Standing }> {
  return apiPost<{ url: string; standing: Standing }>(`${SERVERS}check`, { url });
}

export interface ServerList {
  servers: OutsideServer[];
  available: boolean;
  /** The return address an owner registers with a sign-in server that does not let Playdeck register itself. */
  sign_in_callback?: string | null;
}

export function getServers(): Promise<ServerList> {
  return apiGet<ServerList>(SERVERS, { noCache: true });
}

export async function addServer(url: string): Promise<OutsideServer> {
  const { server } = await apiPost<{ server: OutsideServer }>(SERVERS, { url });
  invalidate(SERVERS);
  return server;
}

export async function switchServer(id: string, enabled: boolean): Promise<OutsideServer> {
  const { server } = await apiPatch<{ server: OutsideServer }>(`${SERVERS}${id}`, { enabled });
  invalidate(SERVERS);
  return server;
}

export async function refreshServer(id: string): Promise<OutsideServer> {
  const { server } = await apiPost<{ server: OutsideServer }>(`${SERVERS}${id}/refresh`, {});
  invalidate(SERVERS);
  return server;
}

export async function removeServer(id: string): Promise<void> {
  await apiDelete<{ removed: boolean }>(`${SERVERS}${id}`);
  invalidate(SERVERS);
}

export function getServerCalls(id: string): Promise<{ calls: OutsideCall[] }> {
  return apiGet<{ calls: OutsideCall[] }>(`${SERVERS}${id}/calls`, { noCache: true });
}

/** The sign-in page of the server's sign-in server, for the owner's browser to go to. */
export async function startSignIn(id: string): Promise<string> {
  const { authorize_url } = await apiPost<{ authorize_url: string }>(`${SERVERS}${id}/sign-in`, {});
  // Security: the browser is sent only to an https sign-in page, whatever the answer held.
  if (!authorize_url.startsWith("https://")) throw new Error("The sign-in page is not an https address.");
  return authorize_url;
}

export async function signOut(id: string): Promise<OutsideServer> {
  const { server } = await apiPost<{ server: OutsideServer }>(`${SERVERS}${id}/sign-out`, {});
  invalidate(SERVERS);
  return server;
}

/** Keep a client the owner registered with the sign-in server. The secret goes to Playdeck's server, sealed there. */
export async function setClient(id: string, clientId: string, clientSecret: string): Promise<OutsideServer> {
  const { server } = await apiPut<{ server: OutsideServer }>(`${SERVERS}${id}/client`, {
    client_id: clientId,
    client_secret: clientSecret || null,
  });
  invalidate(SERVERS);
  return server;
}

/** What a sign-in server sent the owner's browser back to the callback page with. */
export interface SignInAnswer {
  state: string | null;
  code: string | null;
  iss: string | null;
  error: string | null;
  error_description: string | null;
}

/** The answer on the callback page's address, taken off it so the code stays out of the history and any reload. */
export function takeSignInAnswer(): SignInAnswer {
  const params = new URLSearchParams(window.location.search);
  window.history.replaceState(null, "", window.location.pathname);
  return {
    state: params.get("state"),
    code: params.get("code"),
    iss: params.get("iss"),
    error: params.get("error"),
    error_description: params.get("error_description"),
  };
}

export interface SignInFinished {
  is_done: boolean;
  server: string | null;
  detail: string;
}

/**
 * Hand a sign-in server's answer to Playdeck's server in the owner's own session. It finishes the sign-in only for
 * the account that started it, so a sign-in address sent to someone else cannot put their sign-in on a server here.
 */
export async function finishSignIn(answer: SignInAnswer): Promise<SignInFinished> {
  const finished = await apiPost<SignInFinished>(`${SERVERS}sign-in/finish`, answer);
  invalidate(SERVERS);
  return finished;
}

/** How a sign-in came back: which server, and whether it finished. What happened is read from the server list. */
export interface SignInReturn {
  isDone: boolean;
  serverId: string | null;
}

/** Where the callback page sends the owner once Playdeck's server has taken the answer. */
export function signInReturnPath(finished: SignInFinished): string {
  const params = new URLSearchParams({ sign_in: finished.is_done ? "done" : "error" });
  if (finished.server) params.set("server", finished.server);
  return `/dashboard/settings/outside-tools?${params}`;
}

/**
 * The sign-in the callback page sent the owner back from, taken off the address so a reload does not show it again.
 * Only the outcome and the server id are read: anyone can link here, so no text from the address is shown.
 */
export function takeSignInReturn(): SignInReturn | null {
  const params = new URLSearchParams(window.location.search);
  const outcome = params.get("sign_in");
  if (outcome !== "done" && outcome !== "error") return null;
  window.history.replaceState(null, "", window.location.pathname);
  return { isDone: outcome === "done", serverId: params.get("server") };
}
