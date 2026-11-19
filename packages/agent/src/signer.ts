import { signEthereumRequest, signSolanaRequest, solanaAddressFromPublicKey, type Caip2, type EthereumAccount } from '@linkgate/core';
import { ed25519 } from '@noble/curves/ed25519.js';

// An agent proves who it is by signing each request with its own key: the key its owner bound to their
// Concordium account. A signer wraps one such key. The key itself never leaves this module's caller.

export interface AgentSigner {
    /** CAIP-2 id of the chain the key belongs to, for example `eip155:84532`. */
    chain: Caip2;
    /** The agent's address on that chain. */
    address: string;
    /** Returns a copy of the request that carries this agent's signature. Each signature is good once. */
    sign(request: Request): Promise<Request>;
}

/** A signer for an Ethereum-style key, the ERC-8128 way. `account` is a viem local account, or anything shaped like one. */
export function evmSigner(account: EthereumAccount, chainId: number): AgentSigner {
    if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error('a chain id is a whole number above zero');
    return {
        chain: `eip155:${chainId}`,
        address: account.address,
        sign: (request) => signEthereumRequest(request, account, chainId),
    };
}

const ED25519_SEED_BYTES = 32;
// A Solana keypair file holds the seed followed by the public key.
const SOLANA_KEYPAIR_BYTES = 64;

/** A signer for a Solana key. Takes the 32-byte seed, or the 64-byte keypair as Solana's own tools write it. */
export function solanaSigner(secretKey: Uint8Array, chain: Caip2): AgentSigner {
    if (secretKey.length !== ED25519_SEED_BYTES && secretKey.length !== SOLANA_KEYPAIR_BYTES) {
        throw new Error('a Solana secret key is 32 bytes, or 64 with its public key');
    }
    const seed = secretKey.slice(0, ED25519_SEED_BYTES);
    const publicKey = ed25519.getPublicKey(seed);
    return {
        chain,
        address: solanaAddressFromPublicKey(Buffer.from(publicKey).toString('hex')),
        sign: (request) => signSolanaRequest(request, { chain, publicKey, sign: (message) => ed25519.sign(message, seed) }),
    };
}
