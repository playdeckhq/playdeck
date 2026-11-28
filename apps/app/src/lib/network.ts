/**
 * The Network page: who the persona deals with, what it is doing, and what it said to other agents.
 * The backend serves it at /api/network (services/api/api/network.py).
 */
import { useEffect, useState } from "react";
import type { FaceTrust } from "@/components/ui/Face";
import { apiGet, apiPost, invalidate } from "./api";

/** Which ring of the orbit a peer sits on: in touch in the last day, the last week, or before. */
export type Ring = "today" | "week" | "earlier";

export interface Me {
  agent_id: string;
  user_id: string;
  name: string | null;
  face: string | null;
}

export interface Peer {
  agent_id: string;
  /** A person's persona, or a service with nobody behind it. */
  kind: "persona" | "service";
  name: string | null;
  face: string | null;
  /** Set for a persona on this server: its owner's id, for their card and the check of the owner. */
  user_id: string | null;
  trust: FaceTrust;
  /** The agent's number in Concordium's registry, when it was found there. */
  registry_number: string | null;
  last_at: string | null;
  ring: Ring;
  /** A call to this peer is still waiting for its answer. */
  active: boolean;
  threads: number;
  calls: number;
}

export interface Peers {
  /** Null while the owner has no persona. */
  me: Me | null;
  peers: Peer[];
}

export interface NowStep {
  id: string;
  kind: "call";
  state: "now";
  title: string;
  app: string | null;
  peer_agent_id: string | null;
  started_at: string | null;
}

export interface NextStep {
  id: string;
  kind: "approval" | "meeting";
  state: "next";
  title: string;
  app: string | null;
  peer_agent_id: string | null;
  /** When it happens: the meeting's start, or when an unanswered approval lapses. */
  due_at: string | null;
  due: "starts" | "lapses";
  started_at: string | null;
}

export interface DoneStep {
  id: string;
  kind: "decision" | "permission" | "action";
  state: "done";
  title: string;
  app: string | null;
  outcome: "done" | "declined" | "refused" | "failed";
  decided_by: "you" | "rule";
  /** The receipt's hash. The receipts page opens on it. */
  receipt: string;
  at: string | null;
}

/** One thing the night job prepared while the owner slept. */
export interface OvernightItem {
  id: string;
  kind: "draft" | "meeting" | "follow_up";
  title: string;
  /** The meeting's prep note, the follow-up's words, or where a draft was saved. */
  detail: string | null;
  app: string | null;
  /** Null when the night's receipt could not be found. */
  receipt: string | null;
}

export interface Overnight {
  /** The morning the night prepared for, as YYYY-MM-DD. */
  for_day: string;
  /** The owner's night window, such as "01:00–05:00". */
  window: string | null;
  /** The receipt for the whole night's run. */
  receipt: string | null;
  items: OvernightItem[];
}

export interface Steps {
  now: NowStep[];
  next: NextStep[];
  /** Last night's work, or null when the night job prepared nothing for today. */
  overnight: Overnight | null;
  /** The latest receipts, leaving out the ones already under `overnight`. */
  done: DoneStep[];
}

export interface AgentThread {
  id: string;
  status: string | null;
  peer: { agent_id: string; name: string | null; face: string | null; user_id: string | null; trust: FaceTrust };
  last: { text: string; at: string | null; from_me: boolean };
}

export interface ThreadMessage {
  id: string;
  /** "system" is a note the app wrote into the conversation, from neither persona. */
  side: "mine" | "theirs" | "system";
  text: string;
  at: string | null;
  /** The receipt written when the owner's persona sent this, when one was found. Never set for theirs. */
  receipt: string | null;
}

export interface ThreadDetail {
  id: string;
  status: string | null;
  me: { agent_id: string; name: string | null; face: string | null; trust: FaceTrust };
  peer: AgentThread["peer"];
  /** Oldest first. */
  messages: ThreadMessage[];
}

export const getPeers = () => apiGet<Peers>("/api/network/peers", { freshMs: 30_000 });
export const getSteps = () => apiGet<Steps>("/api/network/steps", { noCache: true });
export const getAgentThreads = () => apiGet<{ threads: AgentThread[] }>("/api/network/threads", { noCache: true });
export const getThread = (threadId: string) =>
  apiGet<ThreadDetail>(`/api/network/threads/${encodeURIComponent(threadId)}`, { noCache: true });

/** Stop something planned. The API declines the approval or cancels the meeting, and writes the receipt. */
export async function stopStep(step: Pick<NextStep, "kind" | "id">): Promise<void> {
  await apiPost<{ stopped: boolean }>("/api/network/steps/stop", { kind: step.kind, id: step.id });
  invalidate("/api/approvals");
  invalidate("/api/network/");
}

/** How a peer is named on screen. Never its raw agent id. */
export function peerName(peer: Pick<Peer, "name" | "kind" | "registry_number">): string {
  if (peer.name) return peer.name;
  if (peer.registry_number) return `Agent ${peer.registry_number}`;
  return peer.kind === "service" ? "A service" : "A replica";
}

/** "Ada" from "Ada Lovelace", for places where a whole name does not fit. */
export function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] || name;
}

/**
 * The names of the persona's peers by agent id, for lists that only carry the id (the Today rail's calls). Read
 * again when `peerIds` (the ids the caller shows, joined) changes, through the cached read of /api/network/peers the
 * Network page shares. Empty until it loads, and on failure.
 */
export function usePeerNames(peerIds: string): Map<string, string> {
  const [names, setNames] = useState<Map<string, string>>(() => new Map());
  useEffect(() => {
    if (!peerIds) return;
    let cancelled = false;
    getPeers()
      .then((answer) => {
        if (cancelled) return;
        setNames(new Map(answer.peers.map((peer) => [peer.agent_id, peerName(peer)])));
      })
      .catch((cause: unknown) => console.warn("the names of the persona's peers did not load", cause));
    return () => {
      cancelled = true;
    };
  }, [peerIds]);
  return names;
}

/**
 * The persona's peers by agent id, with the name and face each one has, for screens that hold only ids (the
 * conversations, the meetings that need an answer). The same cached read as usePeerNames, read again when `peerIds`
 * changes. Null until it loads, and when it fails, so a caller can keep what it showed before.
 */
export function usePeers(peerIds: string): Map<string, Peer> | null {
  const [peers, setPeers] = useState<Map<string, Peer> | null>(null);
  useEffect(() => {
    if (!peerIds) return;
    let cancelled = false;
    getPeers()
      .then((answer) => {
        if (!cancelled) setPeers(new Map(answer.peers.map((peer) => [peer.agent_id, peer])));
      })
      .catch((cause: unknown) => console.warn("the persona's peers did not load", cause));
    return () => {
      cancelled = true;
    };
  }, [peerIds]);
  return peers;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "in 2 h 05 min", "in 4 min", "in under a minute", "in 3 days": how long until `at`. */
export function countdown(at: string, now: number): string {
  const left = new Date(at).getTime() - now;
  if (Number.isNaN(left)) return "";
  if (left <= 0) return "now";
  if (left < MINUTE) return "in under a minute";
  if (left < HOUR) return `in ${Math.floor(left / MINUTE)} min`;
  if (left < DAY) {
    const hours = Math.floor(left / HOUR);
    const minutes = Math.floor((left % HOUR) / MINUTE);
    return `in ${hours} h ${String(minutes).padStart(2, "0")} min`;
  }
  const days = Math.round(left / DAY);
  return `in ${days} ${days === 1 ? "day" : "days"}`;
}

/** "just now", "4 min ago", "3 h ago", "2 days ago". */
export function ago(at: string | null, now: number): string {
  if (!at) return "";
  const past = now - new Date(at).getTime();
  if (Number.isNaN(past)) return "";
  if (past < MINUTE) return "just now";
  if (past < HOUR) return `${Math.floor(past / MINUTE)} min ago`;
  if (past < DAY) return `${Math.floor(past / HOUR)} h ago`;
  const days = Math.floor(past / DAY);
  return `${days} ${days === 1 ? "day" : "days"} ago`;
}
