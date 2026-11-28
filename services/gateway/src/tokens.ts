import { AccountAddress, ConcordiumGRPCWebClient } from '@concordium/web-sdk';
import { Cbor, TokenId } from '@concordium/web-sdk/plt';

import { NODE_PORT, NODE_URL } from './concordium';

// The units a persona's price and payments can be in. CCD is the chain's own coin. EUDemo is a protocol-level
// token (PLT) on Concordium testnet, read from the node on 22 Nov 2026 (getTokenInfo): 6 decimals, and its issuer
// keeps an allow list. Neither is real money: EUDemo is a test euro token and is shown as such.
//
// A PLT transfer goes through only when, for a token with an allow list, "both accounts must be on the allow
// list" (Concordium docs, tutorials/plt/operations.rst, token transfer). An account gets on it only through the
// issuer: on testnet, the allow-list dApp after a nationality proof from the account's wallet. So before a PLT is
// offered or paid, both accounts are looked up, and a missing one is said in words instead of sent to the chain.

export type Unit = 'CCD' | 'EUDemo';

/** Decimals of each unit: CCD in micro CCD, EUDemo in millionths. Amounts are always whole numbers of these. */
export const DECIMALS: Readonly<Record<Unit, number>> = { CCD: 6, EUDemo: 6 };

/** The unit an x402 asset names, matched as the x402 Concordium facilitator matches it, ignoring case. */
export function unitOf(asset: string | undefined): Unit | null {
    const named = (asset ?? '').toUpperCase();
    if (named === 'CCD') return 'CCD';
    if (named === 'EUDEMO') return 'EUDemo';
    return null;
}

/** The words a refusal uses when an account is not on a token's allow list. */
export function notListed(account: string, token: string): string {
    return `${account} is not on the ${token} allow list yet`;
}

export interface TokenReader {
    /** True when `account` may hold and receive `token`: the token keeps no allow list, or the account is on it. */
    listed(account: string, token: string): Promise<boolean>;
}

/** Reads token and account state from a Concordium testnet node. Needs no account of its own. */
export class ConcordiumTokens implements TokenReader {
    private readonly client = new ConcordiumGRPCWebClient(NODE_URL, NODE_PORT);

    async listed(account: string, token: string): Promise<boolean> {
        const id = TokenId.fromString(token);
        const info = await this.client.getTokenInfo(id);
        if (Cbor.decode(info.state.moduleState, 'TokenModuleState').allowList !== true) return true;
        let held;
        try {
            held = await this.client.getAccountInfo(AccountAddress.fromBase58(account));
        } catch (cause) {
            // The node answers NOT_FOUND for an address no account has: such an account is on no list.
            if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'NOT_FOUND') return false;
            throw cause;
        }
        const state = held.accountTokens.find((entry) => entry.id.toString().toLowerCase() === token.toLowerCase())?.state.moduleState;
        return state !== undefined && Cbor.decode(state, 'TokenModuleAccountState').allowList === true;
    }
}
