import type { AgentIdLookup, AgentIdPerson } from '@linkgate/gate';

import { optionalSetting, setting } from './settings';

// Reads from BNB Chain who stands behind an agent's key, for the gate's Agent ID lane. The holder of an Agent ID
// stood behind the key with one call to the ledger contract (contracts/src/PlaydeckLedger.sol); the gate asks
// the ledger on every call, through this file.
//
// What rests on BNB Chain: that the key is bound, to which address, and that this address holds the credential
// the ledger was deployed with. All three come from one read of `isVerified(key)`. That the credential is the
// Agent ID contract itself is also read from the chain (`CREDENTIAL()`), never taken from a setting alone.
// What Playdeck asserts: which ledger and which endpoints this gateway reads. Nothing here reads Concordium, and
// a caller that passes here is not a verified owner there.

/** Agent ID ("SPACE ID Agent ID") on BNB Chain, as the hackathon rules name it. It exists on chain 56 only. */
export const AGENT_ID_CONTRACT = '0x60b9262456de011f7d15a54cdd8c48baaa8b022f';
const BNB_CHAIN = 56;
const BNB_TEST_NETWORK = 97;

const PUBLIC_ENDPOINTS: Record<number, string[]> = {
    [BNB_CHAIN]: ['https://bsc-rpc.publicnode.com', 'https://bsc-dataseed.bnbchain.org'],
    [BNB_TEST_NETWORK]: ['https://bsc-testnet-rpc.publicnode.com', 'https://data-seed-prebsc-1-s1.bnbchain.org:8545'],
};

// The first four bytes of keccak256 of each signature (`forge inspect PlaydeckLedger methodIdentifiers`).
const IS_VERIFIED = '0xb9209e33'; // isVerified(address) returns (bool verified, address owner)
const CREDENTIAL = '0x72e5a201'; // CREDENTIAL() returns (address)

/** How long a binding is trusted without asking again. It is also how long a release takes to bite. */
const BOUND_TTL_MS = 30_000;
/**
 * "Nobody stands behind this key" is remembered for less: a holder who has just bound a key should not wait
 * half a minute to be let in, and five seconds still keeps one unbound key from costing a read per request.
 */
const UNBOUND_TTL_MS = 5_000;
/** The credential of a ledger never changes (it is immutable in the contract). This only re-checks the endpoint. */
const ENDPOINT_TTL_MS = 10 * 60_000;
/** A caller is waiting. An endpoint slower than this is skipped for the next one. */
const READ_TIMEOUT_MS = 5_000;
/** Above this many keys the oldest answers are dropped. They would be asked again anyway. */
const REMEMBERED_KEYS = 10_000;

// Matches an Ethereum-style address: 0x followed by exactly 40 hex characters.
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
// Matches one ABI word that holds an address: 24 zeros, then the 40 hex characters of the address (captured).
const ADDRESS_WORD = /^0x0{24}([0-9a-fA-F]{40})$/;
// Matches the answer of isVerified: two ABI words, a boolean (captured, 0 or 1) and an address (captured).
const VERIFIED_ANSWER = /^0x0{63}([01])0{24}([0-9a-fA-F]{40})$/;

export interface LedgerReaderOptions {
    /** 56 for BNB Chain, 97 for its test network. */
    chainId: number;
    /** The ledger contract. */
    ledger: string;
    /**
     * What the ledger must say it asks an owner to hold. On BNB Chain this is the Agent ID contract and nothing
     * else; on the test network, where Agent ID does not exist, the stand-in the ledger was deployed with.
     */
    credential: string;
    /** JSON-RPC endpoints, tried in order. Public ones unless set. */
    endpoints?: string[];
    fetch?: typeof fetch;
    /** Clock in milliseconds. Tests pass their own. */
    now?: () => number;
}

const same = (one: string, other: string): boolean => one.toLowerCase() === other.toLowerCase();

/**
 * The gate's `lanes.agentId` for this gateway. Answers who stands behind a key, remembered for thirty seconds.
 * Throws when no endpoint answered, when an endpoint is on another chain, or when the ledger does not ask for
 * the credential this gateway was told to expect; the gate then refuses the caller. An error is never remembered.
 */
export function ledgerReader(options: LedgerReaderOptions): AgentIdLookup {
    const { chainId, ledger } = options;
    if (chainId !== BNB_CHAIN && chainId !== BNB_TEST_NETWORK) throw new Error('the Agent ID lane reads BNB Chain (56) or its test network (97)');
    if (!ADDRESS.test(ledger) || !ADDRESS.test(options.credential)) throw new Error('the ledger and its credential are addresses: 0x and 40 hex characters');
    // Receipts say "Agent ID" only for the real contract on the real chain. Any other pairing on chain 56 would
    // put that name on something else, so it is refused before the first request.
    if (chainId === BNB_CHAIN && !same(options.credential, AGENT_ID_CONTRACT)) throw new Error('on BNB Chain the ledger must ask for the Agent ID contract');
    const credential: AgentIdPerson['credential'] = chainId === BNB_CHAIN ? 'agent-id' : 'test-stand-in';
    const endpoints = options.endpoints ?? PUBLIC_ENDPOINTS[chainId] ?? [];
    if (endpoints.length === 0) throw new Error('no BNB Chain endpoint to read');
    const send = options.fetch ?? fetch;
    const now = options.now ?? Date.now;
    const checkedAt = new Map<string, number>();
    const known = new Map<string, { at: number; person: AgentIdPerson | null }>();

    async function ask(endpoint: string, method: string, params: unknown[]): Promise<string> {
        const response = await send(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
            signal: AbortSignal.timeout(READ_TIMEOUT_MS),
        });
        if (!response.ok) throw new Error(`the endpoint answered ${response.status}`);
        const said = (await response.json()) as { result?: unknown; error?: { message?: unknown } };
        if (typeof said.result !== 'string') throw new Error(typeof said.error?.message === 'string' ? said.error.message : 'the endpoint gave no result');
        return said.result;
    }

    /** An endpoint is believed only after it showed the right chain and the right ledger. */
    async function check(endpoint: string): Promise<void> {
        const at = checkedAt.get(endpoint);
        if (at !== undefined && now() - at < ENDPOINT_TTL_MS) return;
        const chain = await ask(endpoint, 'eth_chainId', []);
        if (Number.parseInt(chain, 16) !== chainId) throw new Error(`the endpoint is on chain ${Number.parseInt(chain, 16)}, not ${chainId}`);
        const asked = ADDRESS_WORD.exec(await ask(endpoint, 'eth_call', [{ to: ledger, data: CREDENTIAL }, 'latest']))?.[1];
        if (asked === undefined) throw new Error('no ledger at that address');
        if (!same(`0x${asked}`, options.credential)) throw new Error('the ledger asks for another credential than this gateway expects');
        checkedAt.set(endpoint, now());
    }

    async function read(endpoint: string, key: string): Promise<AgentIdPerson | null> {
        await check(endpoint);
        const answer = VERIFIED_ANSWER.exec(await ask(endpoint, 'eth_call', [{ to: ledger, data: `${IS_VERIFIED}${key.slice(2).toLowerCase().padStart(64, '0')}` }, 'latest']));
        if (answer === null) throw new Error('the ledger gave an answer this gateway cannot read');
        const [, verified, owner] = answer;
        if (verified !== '1' || owner === undefined) return null;
        return { owner: `0x${owner.toLowerCase()}`, key: key.toLowerCase(), chain: `eip155:${chainId}`, ledger: ledger.toLowerCase(), credential };
    }

    return async (key) => {
        if (!ADDRESS.test(key)) return null;
        const id = key.toLowerCase();
        const cached = known.get(id);
        if (cached !== undefined && now() - cached.at < (cached.person === null ? UNBOUND_TTL_MS : BOUND_TTL_MS)) return cached.person;

        let failure: unknown = null;
        for (const endpoint of endpoints) {
            try {
                const person = await read(endpoint, id);
                if (known.size >= REMEMBERED_KEYS) known.clear();
                known.set(id, { at: now(), person });
                return person;
            } catch (cause) {
                failure = cause;
            }
        }
        throw new Error(`BNB Chain could not be read: ${failure instanceof Error ? failure.message : 'no endpoint answered'}`);
    };
}

/**
 * The lane as the environment sets it, or `undefined` when no ledger is named and the lane stays closed.
 * GATEWAY_AGENT_ID_LEDGER: the ledger's address. GATEWAY_AGENT_ID_CHAIN: 97 unless set to 56.
 * GATEWAY_AGENT_ID_CREDENTIAL: what the ledger asks for; on chain 56 it is the Agent ID contract and need not be
 * set. GATEWAY_AGENT_ID_RPC: endpoints separated by commas, in place of the public ones.
 */
export function agentIdLaneFromSettings(): AgentIdLookup | undefined {
    const ledger = optionalSetting('GATEWAY_AGENT_ID_LEDGER');
    if (ledger === undefined) return undefined;
    const chainId = Number(setting('GATEWAY_AGENT_ID_CHAIN', String(BNB_TEST_NETWORK)));
    const credential = chainId === BNB_CHAIN ? setting('GATEWAY_AGENT_ID_CREDENTIAL', AGENT_ID_CONTRACT) : setting('GATEWAY_AGENT_ID_CREDENTIAL');
    const endpoints = optionalSetting('GATEWAY_AGENT_ID_RPC')?.split(',').map((endpoint) => endpoint.trim()).filter((endpoint) => endpoint !== '');
    return ledgerReader({ chainId, ledger, credential, ...(endpoints === undefined || endpoints.length === 0 ? {} : { endpoints }) });
}
