import { writeFile } from 'node:fs/promises';

import { decodeErrorResult, decodeFunctionResult, encodeFunctionData, parseAbi, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount, type LocalAccount } from 'viem/accounts';

import type { AgentSigner } from './signer';

// An agent's own key, vouched for by the holder of an Agent ID with one call on BNB Chain.
//
// The Binance Agentic Wallet cannot sign an agent's HTTP requests: it signs typed data only, in Developer Mode,
// one confirmation at a time. So the agent signs with a key of its own, made on the holder's machine, and the
// holder stands behind that key once, in the ledger contract (contracts/src/PlaydeckLedger.sol). This file makes
// the key, builds that one call and reads the ledger. It never sends a transaction by itself: the holder's own
// wallet does, after the holder said yes.
//
// What rests on BNB Chain: who holds an Agent ID, and which key that holder bound. What rests on this machine:
// the key. Nothing here touches Concordium; a key bound here has no verified owner there unless it is also linked.

/** Agent ID ("SPACE ID Agent ID") on BNB Chain. It exists on chain 56 only. */
export const AGENT_ID_CONTRACT = '0x60b9262456de011f7d15a54cdd8c48baaa8b022f';
export const BNB_CHAIN = 56;
export const BNB_TEST_NETWORK = 97;

const PUBLIC_ENDPOINTS: Record<number, string[]> = {
    [BNB_CHAIN]: ['https://bsc-rpc.publicnode.com', 'https://bsc-dataseed.bnbchain.org'],
    [BNB_TEST_NETWORK]: ['https://bsc-testnet-rpc.publicnode.com', 'https://data-seed-prebsc-1-s1.bnbchain.org:8545'],
};

/** The parts of the ledger this package uses, with the errors a bind or a release can end in. */
export const LEDGER_ABI = parseAbi([
    'function bind(address key, uint256 deadline, bytes signature)',
    'function release(address key)',
    'function isVerified(address key) view returns (bool verified, address owner)',
    'function ownerOf(address key) view returns (address owner)',
    'function nonces(address key) view returns (uint256)',
    'function CREDENTIAL() view returns (address)',
    'error NoCredential(address account)',
    'error KeyAlreadyBound(address key, address owner)',
    'error KeyNotBound(address key)',
    'error BadKeyProof()',
    'error ProofExpired(uint256 deadline)',
    'error ZeroKey()',
    'error NotKeyOrOwner(address caller)',
]);

// The statement a key signs to accept an owner, exactly as the contract hashes it (EIP-712, BIND_TYPEHASH).
const BIND_TYPES = {
    Bind: [
        { name: 'owner', type: 'address' },
        { name: 'key', type: 'address' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
    ],
} as const;
/** The EIP-712 domain name and version the contract was written with. A signature under any other is refused. */
const LEDGER_DOMAIN = { name: 'PlaydeckLedger', version: '1' } as const;

/**
 * How long the key's signature stays good. A holder may first have to switch Developer Mode on in their wallet
 * app, so minutes would be too short; a week is also how long that mode lasts.
 */
export const DEFAULT_DEADLINE_DAYS = 7;
const DAY_SECONDS = 86_400;
const READ_TIMEOUT_MS = 8_000;

// Matches an Ethereum-style address: 0x followed by exactly 40 hex characters.
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
// Matches hex data as a node returns it: 0x followed by any even number of hex characters.
const HEX_DATA = /^0x(?:[0-9a-fA-F]{2})*$/;

const same = (one: string, other: string): boolean => one.toLowerCase() === other.toLowerCase();
const NOBODY = `0x${'0'.repeat(40)}`;

export class AgentIdError extends Error {}

/** A call the node refused to run, with the contract's own error data when it gave any. */
class Reverted extends Error {
    constructor(
        message: string,
        readonly data: Hex | null
    ) {
        super(message);
    }
}

export interface LedgerOptions {
    /** The ledger contract. */
    ledger: string;
    /** 56 for BNB Chain, 97 for its test network. */
    chainId: number;
    /** JSON-RPC endpoints, tried in order. Public ones unless set. */
    endpoints?: string[];
    fetch?: typeof fetch;
}

type Ask = (method: string, params: unknown[]) => Promise<string>;

function asker(options: LedgerOptions): Ask {
    const endpoints = options.endpoints ?? PUBLIC_ENDPOINTS[options.chainId] ?? [];
    if (endpoints.length === 0) throw new AgentIdError('name an endpoint with --rpc: there is no public one for this chain');
    const send = options.fetch ?? fetch;
    return async (method, params) => {
        let failure: unknown = null;
        for (const endpoint of endpoints) {
            let said: { result?: unknown; error?: { message?: unknown; data?: unknown } };
            try {
                const response = await send(endpoint, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
                    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
                });
                if (!response.ok) throw new Error(`the endpoint answered ${response.status}`);
                said = (await response.json()) as typeof said;
            } catch (cause) {
                failure = cause;
                continue;
            }
            if (typeof said.result === 'string') return said.result;
            // The node did answer: the call itself was refused. Another endpoint would say the same.
            const data = typeof said.error?.data === 'string' && HEX_DATA.test(said.error.data) ? (said.error.data as Hex) : null;
            throw new Reverted(typeof said.error?.message === 'string' ? said.error.message : 'the endpoint gave no result', data);
        }
        throw new AgentIdError(`BNB Chain could not be read: ${failure instanceof Error ? failure.message : 'no endpoint answered'}`);
    };
}

function checkedOptions(options: LedgerOptions): void {
    if (options.chainId !== BNB_CHAIN && options.chainId !== BNB_TEST_NETWORK) throw new AgentIdError('the ledger lives on BNB Chain (56) or its test network (97)');
    if (!ADDRESS.test(options.ledger)) throw new AgentIdError('the ledger is an address: 0x and 40 hex characters');
}

/** Reads one view function of the ledger. */
async function view(ask: Ask, ledger: string, functionName: 'isVerified' | 'ownerOf' | 'nonces' | 'CREDENTIAL', key?: string): Promise<Hex> {
    const data = functionName === 'CREDENTIAL' ? encodeFunctionData({ abi: LEDGER_ABI, functionName }) : encodeFunctionData({ abi: LEDGER_ABI, functionName, args: [key as Hex] });
    const answer = await ask('eth_call', [{ to: ledger, data }, 'latest']);
    if (!HEX_DATA.test(answer) || answer === '0x') throw new AgentIdError('there is no ledger at that address on this chain');
    return answer as Hex;
}

/**
 * Checks the endpoint is on the chain asked for and that the ledger asks for the right credential. On BNB Chain
 * that must be Agent ID itself, so nothing built here can put the name on another contract.
 */
async function credentialOf(ask: Ask, options: LedgerOptions): Promise<{ address: string; kind: 'agent-id' | 'test-stand-in' }> {
    const chain = Number.parseInt(await ask('eth_chainId', []), 16);
    if (chain !== options.chainId) throw new AgentIdError(`the endpoint is on chain ${chain}, not ${options.chainId}`);
    const address = decodeFunctionResult({ abi: LEDGER_ABI, functionName: 'CREDENTIAL', data: await view(ask, options.ledger, 'CREDENTIAL') });
    if (options.chainId === BNB_CHAIN && !same(address, AGENT_ID_CONTRACT)) throw new AgentIdError('this ledger does not ask for Agent ID. It is not the ledger to bind a key in');
    return { address: address.toLowerCase(), kind: options.chainId === BNB_CHAIN ? 'agent-id' : 'test-stand-in' };
}

export interface KeyStatus {
    key: string;
    /** True when an owner bound the key and holds the credential right now. */
    verified: boolean;
    /** Who bound the key, or `null` when nobody did. */
    owner: string | null;
    chainId: number;
    ledger: string;
    credential: 'agent-id' | 'test-stand-in';
}

/** Who stands behind a key, read from the ledger. */
export async function keyStatus(key: string, options: LedgerOptions): Promise<KeyStatus> {
    checkedOptions(options);
    if (!ADDRESS.test(key)) throw new AgentIdError('a key is named by its address: 0x and 40 hex characters');
    const ask = asker(options);
    const credential = await credentialOf(ask, options);
    const [verified, owner] = decodeFunctionResult({ abi: LEDGER_ABI, functionName: 'isVerified', data: await view(ask, options.ledger, 'isVerified', key) });
    return { key: key.toLowerCase(), verified, owner: same(owner, NOBODY) ? null : owner.toLowerCase(), chainId: options.chainId, ledger: options.ledger.toLowerCase(), credential: credential.kind };
}

/** One call to the ledger, ready for the holder's wallet. Plain JSON, so it can be shown, saved and read back. */
export interface LedgerCall {
    kind: 'bind' | 'release';
    chainId: number;
    /** The holder's address: the only address the call may be sent from. */
    from: string;
    /** The ledger contract. */
    to: string;
    /** Always "0": neither call moves money. */
    value: '0';
    data: Hex;
    key: string;
    /** For a bind: how long the key's signature is good, in seconds since 1970. */
    deadline?: string;
    credential: 'agent-id' | 'test-stand-in';
    /** Whether a node ran the call from the holder's address without it reverting, and if not, why. */
    simulated: { ok: true } | { ok: false; reason: string };
}

function reasonOf(cause: Reverted, call: Pick<LedgerCall, 'from' | 'credential'>): string {
    if (cause.data === null || cause.data === '0x') return 'the call would revert';
    try {
        const error = decodeErrorResult({ abi: LEDGER_ABI, data: cause.data });
        switch (error.errorName) {
            case 'NoCredential':
                return `${call.from} does not hold ${call.credential === 'agent-id' ? 'an Agent ID' : 'the test stand-in for Agent ID'}`;
            case 'KeyAlreadyBound':
                return `the key is already bound to ${error.args[1]}. That owner, or the key itself, releases it first`;
            case 'KeyNotBound':
                return 'the key is not bound to anyone';
            case 'ProofExpired':
                return "the key's signature is past its deadline. Make the request again";
            case 'NotKeyOrOwner':
                return `${call.from} is neither the key nor its owner`;
            default:
                return `the ledger refused: ${error.errorName}`;
        }
    } catch {
        return 'the call would revert';
    }
}

async function simulate(ask: Ask, call: Omit<LedgerCall, 'simulated'>): Promise<LedgerCall['simulated']> {
    try {
        await ask('eth_call', [{ from: call.from, to: call.to, data: call.data, value: '0x0' }, 'latest']);
        return { ok: true };
    } catch (cause) {
        if (cause instanceof Reverted) return { ok: false, reason: reasonOf(cause, call) };
        throw cause;
    }
}

export interface BindOptions extends LedgerOptions {
    /** The agent's own key. It signs here and is never sent anywhere. */
    account: LocalAccount;
    /** The holder's wallet address: the one that holds the Agent ID and will send the call. */
    owner: string;
    deadlineDays?: number;
    /** Clock in milliseconds. Tests pass their own. */
    now?: () => number;
}

/**
 * Builds the one call that binds the agent's key to its holder. The key signs "this owner, this key, this turn,
 * until this time" (EIP-712, as the contract checks it), so nobody else can use the signature and nobody can
 * bind a key they do not hold. Nothing is sent: the result is for the holder's wallet.
 */
export async function prepareBind(options: BindOptions): Promise<LedgerCall> {
    checkedOptions(options);
    if (!ADDRESS.test(options.owner)) throw new AgentIdError("the owner is the holder's wallet address: 0x and 40 hex characters");
    const key = options.account.address;
    if (same(key, options.owner)) throw new AgentIdError('the agent key and the holder are the same address. The agent needs a key of its own');
    const ask = asker(options);
    const credential = await credentialOf(ask, options);

    const bound = decodeFunctionResult({ abi: LEDGER_ABI, functionName: 'ownerOf', data: await view(ask, options.ledger, 'ownerOf', key) });
    if (!same(bound, NOBODY)) {
        throw new AgentIdError(same(bound, options.owner) ? 'this key is already bound to that holder. Nothing to do' : `this key is already bound to ${bound}. That owner, or the key itself, releases it first`);
    }
    const nonce = decodeFunctionResult({ abi: LEDGER_ABI, functionName: 'nonces', data: await view(ask, options.ledger, 'nonces', key) });
    const days = options.deadlineDays ?? DEFAULT_DEADLINE_DAYS;
    if (!Number.isInteger(days) || days < 1 || days > 30) throw new AgentIdError('the deadline is a whole number of days, from 1 to 30');
    const deadline = BigInt(Math.floor((options.now ?? Date.now)() / 1000) + days * DAY_SECONDS);

    const signature = await options.account.signTypedData({
        domain: { ...LEDGER_DOMAIN, chainId: options.chainId, verifyingContract: options.ledger as Hex },
        types: BIND_TYPES,
        primaryType: 'Bind',
        message: { owner: options.owner as Hex, key, nonce, deadline },
    });
    const call = {
        kind: 'bind' as const,
        chainId: options.chainId,
        from: options.owner.toLowerCase(),
        to: options.ledger.toLowerCase(),
        value: '0' as const,
        data: encodeFunctionData({ abi: LEDGER_ABI, functionName: 'bind', args: [key, deadline, signature] }),
        key: key.toLowerCase(),
        deadline: deadline.toString(),
        credential: credential.kind,
    };
    return { ...call, simulated: await simulate(ask, call) };
}

/** Builds the call that switches a key off: its holder stops standing behind it, and every gate stops taking it. */
export async function prepareRelease(key: string, owner: string, options: LedgerOptions): Promise<LedgerCall> {
    checkedOptions(options);
    if (!ADDRESS.test(key) || !ADDRESS.test(owner)) throw new AgentIdError('the key and the owner are addresses: 0x and 40 hex characters');
    const ask = asker(options);
    const credential = await credentialOf(ask, options);
    const call = {
        kind: 'release' as const,
        chainId: options.chainId,
        from: owner.toLowerCase(),
        to: options.ledger.toLowerCase(),
        value: '0' as const,
        data: encodeFunctionData({ abi: LEDGER_ABI, functionName: 'release', args: [key as Hex] }),
        key: key.toLowerCase(),
        credential: credential.kind,
    };
    return { ...call, simulated: await simulate(ask, call) };
}

const CHAIN_NAMES: Record<number, string> = { [BNB_CHAIN]: 'BNB Chain (56)', [BNB_TEST_NETWORK]: 'BNB Chain test network (97)' };

/** What the holder is shown before anything is sent. Every line is a fact about this one call. */
export function previewOf(call: LedgerCall): string {
    const what =
        call.kind === 'bind'
            ? `Stand behind the agent key ${call.key} as its owner.`
            : `Stop standing behind the agent key ${call.key}. Every gate turns it away afterwards.`;
    const rests = call.credential === 'agent-id' ? 'The ledger checks that the sender holds an Agent ID.' : 'Test network: the ledger checks a stand-in for Agent ID, not Agent ID itself.';
    return [
        what,
        `  chain      ${CHAIN_NAMES[call.chainId] ?? call.chainId}`,
        `  contract   ${call.to}  (the ledger; it has no owner, cannot be changed and never holds money)`,
        `  function   ${call.kind === 'bind' ? 'bind(key, deadline, signature)' : 'release(key)'}`,
        `  sent from  ${call.from}`,
        '  value      0. No token approval is asked for. The only cost is the network fee.',
        ...(call.deadline === undefined ? [] : [`  good until ${new Date(Number(call.deadline) * 1000).toISOString()}`]),
        `  ${rests}`,
        call.simulated.ok ? '  A node ran the call without sending it: it goes through.' : `  A node ran the call without sending it: it would fail. ${call.simulated.reason}.`,
        `  calldata   ${call.data}`,
    ].join('\n');
}

/** Runs a command and returns what it printed. The command line passes one that starts the wallet's own tool. */
export type RunWallet = (args: string[]) => Promise<string>;

export interface WalletPreview {
    requestId: string;
    /** True when the wallet will ask the holder again, in its own app, before it sends. */
    requireConfirmation: boolean;
    /** The wallet's own account of the call and its risks, as it answered. Shown to the holder as it is. */
    answer: unknown;
}

function walletAnswer(printed: string, step: string): Record<string, unknown> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(printed);
    } catch {
        throw new AgentIdError(`the wallet's ${step} did not answer in JSON`);
    }
    const { success, data, error, message } = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<string, unknown>;
    if (success !== true || typeof data !== 'object' || data === null) {
        throw new AgentIdError(`the wallet refused the ${step}: ${JSON.stringify(error ?? message ?? parsed).slice(0, 400)}`);
    }
    return data as Record<string, unknown>;
}

/**
 * Has the holder's Agentic Wallet preview the call: it simulates it and scores its risk, and sends nothing.
 * Only on BNB Chain; the wallet does not work on the test network.
 */
export async function walletPreview(call: LedgerCall, run: RunWallet): Promise<WalletPreview> {
    if (call.chainId !== BNB_CHAIN) throw new AgentIdError('the Agentic Wallet works on BNB Chain (56). On the test network the owner sends the call with their own tool');
    if (call.value !== '0') throw new AgentIdError('a call to the ledger made here never carries value');
    const data = walletAnswer(
        await run(['contract-call', 'preview', '--binanceChainId', String(BNB_CHAIN), '--from', call.from, '--to', call.to, '--value', '0', '--inputData', call.data, '--json']),
        'preview'
    );
    // A preview the wallet's risk check stopped comes back with no request id, and must never be executed.
    if (typeof data.requestId !== 'string' || data.requestId === '') throw new AgentIdError('the wallet gave no request id, so there is nothing to send');
    return { requestId: data.requestId, requireConfirmation: data.requireConfirmation === true, answer: data };
}

export interface WalletSent {
    status: string;
    transaction: string | null;
    message: string | null;
}

/** Has the wallet send a call it previewed. Call it only after the holder said yes to that preview. */
export async function walletExecute(preview: Pick<WalletPreview, 'requestId'>, run: RunWallet): Promise<WalletSent> {
    const data = walletAnswer(await run(['contract-call', 'execute', '--requestId', preview.requestId, '--json']), 'execute');
    return {
        status: typeof data.status === 'string' ? data.status : 'UNKNOWN',
        transaction: typeof data.txHash === 'string' ? data.txHash : null,
        message: typeof data.message === 'string' ? data.message : null,
    };
}

export interface GeneratedEvmKey {
    path: string;
    address: string;
}

/**
 * Makes a new secp256k1 key for an agent and stores it at `path`, readable by its owner only (0600), in the form
 * `--key file:<path>` reads. Never overwrites a file: a key that is lost cannot be made again.
 */
export async function generateEvmAgentKey(path: string): Promise<GeneratedEvmKey> {
    const key = generatePrivateKey();
    await writeFile(path, `${key}\n`, { mode: 0o600, flag: 'wx' });
    return { path, address: privateKeyToAccount(key).address };
}

/**
 * A fetch for an agent whose key an Agent ID holder stands behind: every request is signed with the key, and no
 * badge is sent, which is how a gate knows to look the key up on the ledger instead of on Concordium.
 */
export function createKeyFetch(options: { signer: AgentSigner; fetch?: typeof fetch }): typeof fetch {
    const send = options.fetch ?? fetch;
    return async (input, init) => send(await options.signer.sign(new Request(input, init)));
}
