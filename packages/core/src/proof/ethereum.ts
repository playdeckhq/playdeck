import { createSignerClient, createVerifierClient, type EthHttpSigner, type VerifyFailReason } from '@slicekit/erc8128';
import { verifyMessage } from 'viem';

import type { Caip2 } from '../types';
import type { NonceStore } from './nonce';
import { CLOCK_SKEW_SECONDS, MAX_VALIDITY_SECONDS } from './solana';

// A request signed with an Ethereum key follows ERC-8128: RFC 9421 HTTP Message Signatures, signed with EIP-191.
// The signing and the checking are the reference library's. This file fixes the policy and narrows the result
// to what the gate needs.

/** The part of a viem local account this needs. */
export interface EthereumAccount {
    address: `0x${string}`;
    signMessage(args: { message: { raw: Uint8Array } }): Promise<`0x${string}`>;
}

export interface EthereumSignOptions {
    /** How long the signature stays valid. The library's default is one minute. */
    validitySeconds?: number;
    /** Signing time in seconds since 1970, for test vectors. */
    created?: number;
    /** A fixed nonce, for test vectors. */
    nonce?: string;
}

export type EthereumVerdict =
    | { ok: true; chain: Caip2; address: `0x${string}`; created: number; expires: number }
    | { ok: false; reason: VerifyFailReason; detail?: string };

export interface EthereumVerifyOptions {
    nonceStore: NonceStore;
    /** Clock in milliseconds. Tests pass their own. */
    now?: () => number;
}

/** Returns a copy of the request that carries an ERC-8128 signature from the account. */
export async function signEthereumRequest(
    request: Request,
    account: EthereumAccount,
    chainId: number,
    options: EthereumSignOptions = {}
): Promise<Request> {
    const signer: EthHttpSigner = {
        address: account.address,
        chainId,
        signMessage: (message) => account.signMessage({ message: { raw: message } }),
    };
    return createSignerClient(signer).signRequest(request, {
        ...(options.validitySeconds === undefined ? {} : { ttlSeconds: options.validitySeconds }),
        ...(options.created === undefined ? {} : { created: options.created }),
        ...(options.nonce === undefined ? {} : { nonce: options.nonce }),
    });
}

/**
 * Checks an ERC-8128 signature. Only ordinary keys are accepted: a smart-contract wallet has no key that the
 * Key Registry could bind to an owner, and checking one would need a call to its chain.
 */
export async function verifyEthereumRequest(request: Request, options: EthereumVerifyOptions): Promise<EthereumVerdict> {
    const now = options.now;
    const verifier = createVerifierClient({
        // viem recovers the signer from the signature itself, with no network call.
        verifyMessage: ({ address, message, signature }) => verifyMessage({ address, message, signature }),
        nonceStore: options.nonceStore,
        defaults: {
            // A signature without a nonce could be sent again and again.
            replayable: false,
            // The key that signed is the caller. Delegated signing is a later feature.
            principal: 'direct',
            accountVerification: 'eoa-only',
            maxValiditySec: MAX_VALIDITY_SECONDS,
            clockSkewSec: CLOCK_SKEW_SECONDS,
            ...(now === undefined ? {} : { now: () => Math.floor(now() / 1000) }),
        },
    });

    // A nonce store that fails does not throw out of here: the library answers
    // `signature_verification_unavailable`, so the request is refused and the caller can tell an outage from a
    // bad signature.
    const result = await verifier.verifyRequest({ request });

    if (!result.ok) {
        return result.detail === undefined ? { ok: false, reason: result.reason } : { ok: false, reason: result.reason, detail: result.detail };
    }
    if (result.delegated) return { ok: false, reason: 'principal_not_allowed', detail: 'delegated signatures are not accepted' };
    return {
        ok: true,
        chain: `eip155:${result.signer.chainId}`,
        address: result.signer.address,
        created: result.params.created,
        expires: result.params.expires,
    };
}
