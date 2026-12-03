/**
 * The owner's side of the Agent ID lane (services/api/api/agentid.py): whether the lane is on and the owner's agent
 * bound, and the bind call for the holder's own agent to send from the holder's own wallet. Nothing here connects to
 * a wallet, and the holder's address goes to the API only, never into anything this app keeps.
 */
import { apiGet, apiPost } from "./api";

export interface AgentIdStatus {
  lane_on: boolean;
  /** True while an Agent ID holder stands behind the agent's key, as read from the ledger. */
  bound: boolean;
  /** 56 for BNB Chain, 97 for its test network. Null while the lane is off. */
  chain_id: number | null;
}

/** The bind call the agent's key signed, ready for the holder's agent. */
export interface BindCall {
  contract: string;
  chain_id: number;
  calldata: string;
  /** Unix seconds. After this the ledger refuses the call. */
  deadline: number;
  /** One line the holder pastes into their own agent. */
  sentence: string;
}

export interface LaneWords {
  chainName: string;
  explorer: string;
  explorerName: string;
  /** What the agent shows once bound. */
  boundLabel: string;
  /** A note for the page, or null. */
  note: string | null;
}

// Agent ID exists on BNB Chain only. On the test network the ledger checks a stand-in, which this app never calls an
// Agent ID (the same rule as lib/agent-id.ts).
const LANES: Record<number, LaneWords> = {
  56: {
    chainName: "BNB Chain",
    explorer: "https://bscscan.com",
    explorerName: "BscScan",
    boundLabel: "Verified owner (Agent ID)",
    note: null,
  },
  97: {
    chainName: "BNB Chain test network",
    explorer: "https://testnet.bscscan.com",
    explorerName: "BscScan (test network)",
    boundLabel: "Bound to the test stand-in for Agent ID",
    note: "This server reads the BNB Chain test network, where a test stand-in takes the place of Agent ID.",
  },
};

// Matches an Ethereum-style address: 0x followed by exactly 40 hex characters.
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export function laneWords(chainId: number | null): LaneWords | null {
  return chainId === null ? null : (LANES[chainId] ?? null);
}

/** The contract on its chain's explorer. Only a real address goes into a link: the value came over the network. */
export function contractUrl(words: LaneWords, contract: string): string | null {
  return ADDRESS.test(contract) ? `${words.explorer}/address/${contract}` : null;
}

export function getAgentIdStatus(): Promise<AgentIdStatus> {
  return apiGet<AgentIdStatus>("/api/agentid/status", { noCache: true });
}

export function makeBindCall(holderAddress: string): Promise<BindCall> {
  return apiPost<BindCall>("/api/agentid/bind-request", { holder_address: holderAddress });
}
