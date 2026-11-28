/**
 * The words for a verified owner, written once so every screen says the same thing.
 *
 * A badge shows that an account which passed an identity check owns the agent. On Concordium's test network that
 * check is passed with a test identity: no document was looked at. So while the app runs there, the label and the
 * sentence both say "test network", and nothing claims a real person was checked.
 */
import { CHAIN_UI } from "./chainUi";
import { EXPLORER_NETWORK } from "./explorer";

/** True unless the network is Concordium's main one. With none given, the network this app runs on. */
export function isTestNetwork(network?: string | null): boolean {
  return (network || EXPLORER_NETWORK) !== "mainnet";
}

/** The pill. */
export function verifiedOwnerLabel(network?: string | null): string {
  return isTestNetwork(network) ? "Verified owner, test network" : "Verified owner";
}

/**
 * The pill on the public card, where the reader is a stranger: it also names who did the check. Inside the app the
 * short pill is enough, because the page around it already says Concordium.
 */
export function verifiedOwnerPublicLabel(network?: string | null): string {
  return isTestNetwork(network) ? "Verified owner on Concordium, test network" : "Verified owner on Concordium";
}

/** What the pill means, in one sentence. */
export function verifiedOwnerMeaning(network?: string | null): string {
  return isTestNetwork(network)
    ? "An identity-verified account on Concordium's test network stands behind this agent. Its identity is a test identity."
    : "An identity-verified account on Concordium stands behind this agent.";
}

export const TEST_IDENTITY_NOTE = "On the test network the identity behind an account is a test identity.";

// While the chain screens are off (chainUi.ts) the pill says only that an owner is on record: "verified" would need
// the chain to explain, and on the test network no real identity was checked.
const ON_RECORD = "Owner on record";

/** The pill inside the app, whichever way the chain screens are set. */
export function ownerLabel(network?: string | null): string {
  return CHAIN_UI ? verifiedOwnerLabel(network) : ON_RECORD;
}

/** The pill on the public card, whichever way the chain screens are set. */
export function ownerPublicLabel(network?: string | null): string {
  return CHAIN_UI ? verifiedOwnerPublicLabel(network) : ON_RECORD;
}

/** What the pill means, whichever way the chain screens are set. */
export function ownerMeaning(network?: string | null): string {
  return CHAIN_UI ? verifiedOwnerMeaning(network) : "Its owner is on record as standing behind this agent.";
}
