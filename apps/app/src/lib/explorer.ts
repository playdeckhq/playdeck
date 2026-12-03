/**
 * Links to Concordium's public explorer, for everything the app shows on chain. One explorer everywhere:
 * ccdexplorer.io serves each page from the server, so a link was checked to open a real page with one GET (22 Nov
 * 2026: an account, a transaction, the Agent Registry contract, and a registered-data receipt anchor whose data it
 * shows). The other testnet explorer answers every address with the same client-side shell, a made-up hash included.
 */

const EXPLORER = "https://ccdexplorer.io";
/** Only the network the app runs and pays on. */
export const EXPLORER_NETWORK = "testnet";

// Matches a Concordium account address: 50 base58 characters, the digits and letters without 0, O, I and l. An
// address is a version byte, 32 bytes and a 4-byte checksum, which base58 always writes in 50 characters.
const ACCOUNT_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{50}$/;
// Matches a Concordium transaction hash: exactly 64 characters, each 0 to 9 or a to f.
const TRANSACTION_HASH = /^[0-9a-f]{64}$/;

/** True for text written as a Concordium account. A value read from the network is checked with this before it becomes a link. */
export function isAccountAddress(value: string): boolean {
  return ACCOUNT_ADDRESS.test(value);
}

/** True for text written as a Concordium transaction hash. A value read from the network is checked with this before it becomes a link. */
export function isTransactionHash(value: string): boolean {
  return TRANSACTION_HASH.test(value);
}

export function explorerAccount(account: string): string {
  return `${EXPLORER}/${EXPLORER_NETWORK}/account/${encodeURIComponent(account)}`;
}

export function explorerTransaction(hash: string): string {
  return `${EXPLORER}/${EXPLORER_NETWORK}/transaction/${encodeURIComponent(hash)}`;
}

export function explorerContract(index: number, subindex = 0): string {
  return `${EXPLORER}/${EXPLORER_NETWORK}/instance/${index}/${subindex}`;
}

/** A registerData transaction, such as a receipt anchor. Its page shows the registered data under the event. */
export function explorerRegisteredData(hash: string): string {
  return explorerTransaction(hash);
}
