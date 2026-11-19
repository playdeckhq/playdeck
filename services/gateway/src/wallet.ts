import { AccountAddress, ConcordiumGRPCWebClient, verifyMessageSignature, type AccountInfo, type AccountTransactionSignature } from '@concordium/web-sdk';

import { NODE_PORT, NODE_URL } from './concordium';

// Whether a message was signed by a Concordium account, checked against the keys the chain holds for that account.
// Signing in with a wallet rests on this: the API hands out a message, the wallet signs it, and only whoever
// holds the account's keys can have made the signature.

/** What the check needs from an account: its address, its keys, and how many of them have to sign. */
export type AccountKeys = Pick<AccountInfo, 'accountAddress' | 'accountThreshold' | 'accountCredentials'>;

export interface AccountReader {
    /** The account as of the last final block. Null when the chain has no such account. */
    keysOf(account: AccountAddress.Type): Promise<AccountKeys | null>;
}

/** Reads accounts from a Concordium testnet node. Needs no account of its own. */
export class ConcordiumAccounts implements AccountReader {
    private readonly client = new ConcordiumGRPCWebClient(NODE_URL, NODE_PORT);

    async keysOf(account: AccountAddress.Type): Promise<AccountKeys | null> {
        try {
            return await this.client.getAccountInfo(account);
        } catch (cause) {
            // The node answers NOT_FOUND for an address no account has. Anything else is the node failing.
            if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'NOT_FOUND') return null;
            throw cause;
        }
    }
}

/** A sign-in message is a few lines of text. Nothing this long was handed out by the API. */
const MAX_MESSAGE_CHARS = 2_000;

/** Credentials and keys are numbered in one byte on Concordium, so no index is above this. */
const MAX_INDEX = 255;

/** A wallet sends one signature, a shared account a handful. The cap keeps one request from buying thousands of checks. */
const MAX_SIGNATURES = 32;

// Matches an index as a wallet writes it: a whole number with no sign and no leading zero, at most three digits.
// The SDK reads these with Number(), so "0" and "00" would both mean credential 0 and one signature would be
// counted as two. Only the one spelling is taken.
const INDEX = /^(0|[1-9][0-9]{0,2})$/;

// Matches an Ed25519 signature in hex: 64 bytes, so exactly 128 hex digits.
const SIGNATURE_HEX = /^[0-9a-f]{128}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIndex(text: string): boolean {
    return INDEX.test(text) && Number(text) <= MAX_INDEX;
}

/** The signature as the SDK takes it, or null when what was sent is not a signature a wallet would make. */
export function parseSignature(given: unknown): AccountTransactionSignature | null {
    if (!isRecord(given)) return null;
    const parsed: AccountTransactionSignature = {};
    let count = 0;
    for (const [credential, keys] of Object.entries(given)) {
        if (!isIndex(credential) || !isRecord(keys)) return null;
        const signatures: Record<number, string> = {};
        for (const [key, signature] of Object.entries(keys)) {
            if (!isIndex(key) || typeof signature !== 'string' || !SIGNATURE_HEX.test(signature)) return null;
            count += 1;
            if (count > MAX_SIGNATURES) return null;
            signatures[Number(key)] = signature.toLowerCase();
        }
        // A credential with nothing under it has not signed, and must not count as one that has.
        if (Object.keys(signatures).length === 0) return null;
        parsed[Number(credential)] = signatures;
    }
    return count === 0 ? null : parsed;
}

/** One request to have a signature checked, or null when it is not one. */
export function parseSigned(body: unknown): { account: AccountAddress.Type; message: string; signature: AccountTransactionSignature } | null {
    if (!isRecord(body)) return null;
    const { account, message, signature } = body;
    if (typeof account !== 'string' || typeof message !== 'string' || message === '' || message.length > MAX_MESSAGE_CHARS) return null;
    const parsed = parseSignature(signature);
    if (parsed === null) return null;
    try {
        return { account: AccountAddress.fromBase58(account), message, signature: parsed };
    } catch {
        // Not an address: wrong length, wrong alphabet or a checksum that does not hold.
        return null;
    }
}

export type SignatureCheck =
    | { valid: true; account: string }
    | { valid: false; reason: 'no_such_account' | 'not_the_account_address' | 'not_signed_by_account' };

/**
 * Checks the signature against the account's keys on chain. Enough credentials have to have signed, each with
 * enough of its keys, exactly as the chain asks for a transaction from that account.
 */
export async function checkSignature(
    reader: AccountReader,
    account: AccountAddress.Type,
    message: string,
    signature: AccountTransactionSignature
): Promise<SignatureCheck> {
    const keys = await reader.keysOf(account);
    if (keys === null) return { valid: false, reason: 'no_such_account' };
    // Every account answers to many addresses that share their first 29 bytes. Only the account's own address is
    // taken, so one account is one identity and cannot sign in as sixteen million.
    if (!AccountAddress.equals(keys.accountAddress, account)) return { valid: false, reason: 'not_the_account_address' };

    let signed: boolean;
    try {
        signed = await verifyMessageSignature(message, signature, keys);
    } catch {
        // The SDK throws for a signature that names a credential or key the account does not have, and for one
        // that is not a point on the curve. None of those proves the account, so each is a no.
        signed = false;
    }
    return signed ? { valid: true, account: AccountAddress.toBase58(keys.accountAddress) } : { valid: false, reason: 'not_signed_by_account' };
}
