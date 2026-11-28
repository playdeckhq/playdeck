// The Agent ID lane, as the site states it: where the ledger is, and how a visitor's browser reads it.
//
// One block says where the ledger is. While it is undefined the /agent-id page says the ledger is not deployed
// and shows no address, no count and no link. Nothing here is a claim of ours once it is set: the page reads the
// chain from the visitor's browser and links the explorer, so a stranger checks it without asking Playdeck.

export type LedgerChainId = 56 | 97;

export interface AgentIdLedger {
    /** The ledger contract (contracts/src/PlaydeckLedger.sol). */
    address: string;
    /** 56 for BNB Chain, 97 for its test network. */
    chainId: LedgerChainId;
    /** What the ledger asks an owner to hold: Agent ID on 56, the test stand-in on 97. */
    credential: string;
}

/** Set when a ledger exists. Until then the page says so and shows nothing else about it. */
export const AGENT_ID_LEDGER: AgentIdLedger | undefined = undefined;

/** Agent ID itself. It exists on BNB Chain (56) only. */
export const AGENT_ID_CONTRACT = '0x60b9262456de011f7d15a54cdd8c48baaa8b022f';

interface LedgerChain {
    name: string;
    explorer: string;
    explorerName: string;
    /** A public endpoint that answers a browser. */
    endpoint: string;
}

export const LEDGER_CHAINS: Record<LedgerChainId, LedgerChain> = {
    56: { name: 'BNB Chain', explorer: 'https://bscscan.com', explorerName: 'BscScan', endpoint: 'https://bsc-rpc.publicnode.com' },
    97: { name: 'BNB Chain test network', explorer: 'https://testnet.bscscan.com', explorerName: 'BscScan (test network)', endpoint: 'https://bsc-testnet-rpc.publicnode.com' },
};

// Matches an Ethereum-style address: 0x followed by exactly 40 hex characters.
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** An address on the explorer of its chain, or `null` for anything that is not an address. */
export function addressOnExplorer(chainId: LedgerChainId, address: string): string | null {
    return ADDRESS.test(address) ? `${LEDGER_CHAINS[chainId].explorer}/address/${address.toLowerCase()}` : null;
}

export function shortAddress(address: string): string {
    return address.length <= 13 ? address : `${address.slice(0, 6)}…${address.slice(-4)}`;
}

// The first four bytes of keccak256 of each signature (`forge inspect PlaydeckLedger methodIdentifiers`).
const CREDENTIAL = '0x72e5a201'; // CREDENTIAL() returns (address)
const OWNER_COUNT = '0x0db02622'; // ownerCount() returns (uint256)

// Matches one ABI word as a node returns it: 0x followed by exactly 64 hex characters.
const WORD = /^0x[0-9a-fA-F]{64}$/;

/** A page that hangs on a slow endpoint is worse than one that says it could not read. */
const READ_TIMEOUT_MS = 8_000;

export type LedgerReading =
    | {
          read: true;
          /**
           * `ownerCount()` of the ledger: addresses that stand behind at least one key right now. It counts
           * bindings. Whether each of them still holds the credential is read by the gate on every request.
           */
          owners: number;
          credentialMatches: boolean;
      }
    | { read: false; why: 'unreachable' | 'no-ledger' };

/**
 * Reads the ledger from a public endpoint: that it is there, what it asks an owner to hold, and how many owners
 * stand behind a key. Never throws; whatever goes wrong is a reading that says it could not be read.
 */
export async function readLedger(ledger: AgentIdLedger, send: typeof fetch = fetch): Promise<LedgerReading> {
    const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
    const ask = async (method: string, params: unknown[]): Promise<string> => {
        const response = await send(LEDGER_CHAINS[ledger.chainId].endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
            signal,
        });
        const said = (await response.json()) as { result?: unknown };
        if (!response.ok || typeof said.result !== 'string') throw new Error('the endpoint gave no result');
        return said.result;
    };
    try {
        if (Number.parseInt(await ask('eth_chainId', []), 16) !== ledger.chainId) return { read: false, why: 'unreachable' };
        const credential = await ask('eth_call', [{ to: ledger.address, data: CREDENTIAL }, 'latest']);
        // An address with no contract answers with nothing. A count from it would be a made-up zero.
        if (!WORD.test(credential)) return { read: false, why: 'no-ledger' };
        const counted = await ask('eth_call', [{ to: ledger.address, data: OWNER_COUNT }, 'latest']);
        if (!WORD.test(counted)) return { read: false, why: 'no-ledger' };
        const owners = BigInt(counted);
        // A count that does not fit a number is not one this ledger could hold. It is not shown.
        if (owners > BigInt(Number.MAX_SAFE_INTEGER)) return { read: false, why: 'unreachable' };
        return { read: true, owners: Number(owners), credentialMatches: credential.slice(-40).toLowerCase() === ledger.credential.slice(2).toLowerCase() };
    } catch {
        // A refused request, a timeout and an answer that is not JSON all mean the same to a visitor.
        return { read: false, why: 'unreachable' };
    }
}
