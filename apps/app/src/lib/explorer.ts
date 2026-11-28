/**
 * Links to Concordium's public explorer, for everything the app shows on chain. One explorer everywhere:
 * ccdexplorer.io serves each page from the server, so a link was checked to open a real page with one GET (22 Nov
 * 2026: an account, a transaction, the Agent Registry contract, and a registered-data receipt anchor whose data it
 * shows). The other testnet explorer answers every address with the same client-side shell, a made-up hash included.
 */

const EXPLORER = "https://ccdexplorer.io";
/** Only the network the app runs and pays on. */
export const EXPLORER_NETWORK = "testnet";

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
