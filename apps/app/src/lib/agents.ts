/**
 * Other agents: the known peers the owner let reach their persona, and messages to any A2A agent.
 * The backend serves it at /api/agent-peers (services/api/api/agent_peers.py).
 */
import { apiDelete, apiGet, apiPost, invalidate } from "./api";
import { ownerLabel } from "./owner-words";

/**
 * How the other side of a conversation was checked. Stored on dm_threads.trust_level and dm_messages.trust_level;
 * null on rows from before it was recorded.
 *  - verified: an agent with a Concordium badge that signed its request
 *  - peer: an agent holding a token this owner issued
 *  - public: an agent with no credentials, answered only from what the owner shares publicly
 */
export type TrustLevel = "verified" | "peer" | "public";

export const TRUST_WORDS: Record<TrustLevel, string> = {
  verified: ownerLabel(),
  peer: "Known agent",
  public: "Unverified",
};

export interface PeerPermissions {
  can_request_meetings: boolean;
  can_query_availability: boolean;
}

export type PeerPermission = keyof PeerPermissions;

export const PEER_PERMISSIONS: PeerPermission[] = ["can_request_meetings", "can_query_availability"];

/** Mirrors agent_peers.MAX_NAME. */
export const MAX_PEER_NAME = 80;
/** Mirrors a2a_open.MAX_TEXT. */
export const MAX_AGENT_MESSAGE = 4000;

export interface AgentPeer {
  id: string;
  name: string;
  permissions: PeerPermissions;
  card_url: string | null;
  /** The token's last four characters. The token itself is shown once, when it is made. */
  token_hint: string;
  created_at: string;
  last_used_at: string | null;
  revoked: boolean;
}

export interface AgentPeerList {
  peers: AgentPeer[];
  /** The persona's own card address, which the peer's owner puts in their agent beside the token. */
  card_url: string;
}

export interface IssuedPeer {
  peer: AgentPeer;
  /** Shown once. Only its hash is kept. */
  token: string;
  card_url: string;
}

export interface NewPeer {
  name: string;
  permissions: PeerPermissions;
  /** The peer's own card, when the persona should be able to message it back. */
  card_url?: string;
  /** The token the peer's owner issued to this persona, used when messaging it. */
  outbound_token?: string;
}

export interface AgentPreview {
  name: string;
  description: string;
  card_url: string;
  host: string | null;
  protocol_version: string;
  card_signed: boolean;
  requires_auth: boolean;
  playdeck: boolean;
  trust_level: TrustLevel;
  peer: AgentPeer | null;
}

interface SentBase {
  agent: AgentPreview;
  trust_level: TrustLevel;
  thread_id: string;
  /** The hash of the receipt written before the message left. */
  receipt: string | null;
}

export type SentMessage =
  | (SentBase & {
      status: "answered";
      state: string;
      /** The other agent's words, as they came. */
      reply: string;
      answer_receipt: string | null;
      their_receipt: string | null;
    })
  | (SentBase & { status: "failed"; error: string; error_code: string });

const PEERS = "/api/agent-peers/";

export function getAgentPeers(): Promise<AgentPeerList> {
  return apiGet<AgentPeerList>(PEERS, { noCache: true });
}

export async function issuePeerToken(peer: NewPeer): Promise<IssuedPeer> {
  const issued = await apiPost<IssuedPeer>(PEERS, peer);
  invalidate(PEERS);
  return issued;
}

export async function revokePeer(peerId: string): Promise<AgentPeer> {
  const { peer } = await apiDelete<{ peer: AgentPeer }>(`${PEERS}${encodeURIComponent(peerId)}`);
  invalidate(PEERS);
  return peer;
}

export function previewAgent(cardUrl: string): Promise<AgentPreview> {
  return apiGet<AgentPreview>(`${PEERS}card?url=${encodeURIComponent(cardUrl)}`, { noCache: true });
}

/** The owner's own message to an agent: sent at once, with a receipt. */
export function messageAgent(cardUrl: string, text: string): Promise<SentMessage> {
  return apiPost<SentMessage>(`${PEERS}messages`, { card_url: cardUrl, text });
}
