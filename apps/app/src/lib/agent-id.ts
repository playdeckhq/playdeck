/**
 * A caller on the Agent ID lane, in the words the app shows it with. The gate read from BNB Chain that the
 * holder of an Agent ID stands behind the caller's key (services/gateway/src/agentid.ts); this file only names
 * what it read. Such a caller has no badge and no verified owner on Concordium, so nothing here says "verified
 * owner": the one label with "verified" in it names Agent ID as what vouches, and only on BNB Chain itself.
 */

/** Who stood behind a caller's key, as the API passes on the gate's record of it. */
export interface AgentIdPerson {
  /** The address that holds the credential and bound the key. Not a Concordium account. */
  owner: string;
  key: string;
  /** The chain the ledger is on, as "eip155:<chain id>". */
  chain: string;
  /** The ledger contract the gate read. */
  ledger: string;
  /** What the gate's receipt says the decision rested on. */
  rests_on: string | null;
}

export interface AgentIdCaller {
  /** What the holder is, as a heading. */
  label: string;
  /** The same, with the shortened address, to go in a sentence after "an agent of". */
  whose: string;
  /** The holder's address, shortened. */
  holder: string;
  chainName: string;
  /** What vouches for the caller, to go after "Rule:". */
  rule: string;
  /** True for the two chains a ledger can be on. Only then does the caller get the lane's own pill. */
  known: boolean;
  /** The ledger on its chain's explorer. Null for a chain this app has no explorer for. */
  ledgerUrl: string | null;
  explorerName: string | null;
}

interface KnownChain {
  chainName: string;
  explorer: string;
  explorerName: string;
  label: string;
  whose: string;
  rule: string;
}

// The two chains a ledger can be on. Agent ID exists on BNB Chain only; on the test network the ledger checks a
// stand-in, and the app must never call that an Agent ID.
const CHAINS: Record<string, KnownChain> = {
  "eip155:56": {
    chainName: "BNB Chain",
    explorer: "https://bscscan.com",
    explorerName: "BscScan",
    label: "Verified person (Agent ID)",
    whose: "Agent ID holder",
    rule: "Agent ID holders, read from BNB Chain",
  },
  "eip155:97": {
    chainName: "BNB Chain test network",
    explorer: "https://testnet.bscscan.com",
    explorerName: "BscScan (test network)",
    label: "Test stand-in for Agent ID",
    whose: "test stand-in holder",
    rule: "a test stand-in for Agent ID, read from the BNB Chain test network",
  },
};

// Matches an Ethereum-style address: 0x followed by exactly 40 hex characters.
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function short(address: string): string {
  return address.length <= 13 ? address : `${address.slice(0, 6)}…${address.slice(-4)}`;
}

export function agentIdCaller(person: AgentIdPerson): AgentIdCaller {
  const holder = short(person.owner);
  const chain = CHAINS[person.chain];
  if (chain === undefined) {
    // A chain this build does not know gets no name it has not earned and no link.
    return { label: "Key holder on another chain", whose: `key holder ${holder}`, holder, chainName: person.chain, rule: "a ledger this app does not know", known: false, ledgerUrl: null, explorerName: null };
  }
  return {
    label: chain.label,
    whose: `${chain.whose} ${holder}`,
    holder,
    chainName: chain.chainName,
    rule: chain.rule,
    known: true,
    // Only a real address goes into a link: the value came over the network.
    ledgerUrl: ADDRESS.test(person.ledger) ? `${chain.explorer}/address/${person.ledger.toLowerCase()}` : null,
    explorerName: chain.explorerName,
  };
}
