
import {
    AccountAddress,
    ConcordiumGRPCWebClient,
    DataBlob,
    Transaction,
    TransactionExpiry,
    TransactionHash,
    buildAccountSigner,
    parseWallet,
    type AccountSigner,
} from '@concordium/web-sdk';

import type { AnchorChain } from './anchor';
import { walletExport } from './settings';

// Concordium testnet, as the place anchors are written to and read back from. An anchor is a "register data"
// transaction: it stores up to 256 bytes on chain and changes nothing else.

export const NODE_URL = 'https://grpc.testnet.concordium.com';
export const NODE_PORT = 20000;
/**
 * The bytes of an account address that name the account. Concordium accounts have aliases: addresses that share the
 * first 29 bytes and differ in the last 3 are the same account, with the same keys and balance.
 */
const ACCOUNT_IDENTITY_BYTES = 29;

/** The account an address names, the same for every alias of it. Compare accounts with this, never as strings. */
export function canonicalAccount(address: AccountAddress.Type): string {
    return Buffer.from(AccountAddress.toBuffer(address)).subarray(0, ACCOUNT_IDENTITY_BYTES).toString('hex');
}

/** A transaction is final in a few seconds. This leaves room for a slow node. */
const TRANSACTION_LIFETIME_MS = 6 * 60 * 1000;

export class ConcordiumAnchors implements AnchorChain {
    private readonly client = new ConcordiumGRPCWebClient(NODE_URL, NODE_PORT);

    private constructor(
        private readonly sender: AccountAddress.Type | null,
        private readonly signer: AccountSigner | null
    ) {}

    /** Reads only. Enough to check anchors, which needs no account. */
    static reader(): ConcordiumAnchors {
        return new ConcordiumAnchors(null, null);
    }

    /**
     * Signs with the account in a wallet export, named as a file or given as its text. Only a testnet account is
     * accepted: this build has no reason to spend real funds, and a wrong file must not make it.
     */
    static async fromExport(file: string): Promise<ConcordiumAnchors> {
        const text = await walletExport(file);
        const parsed = JSON.parse(text) as { environment?: string; value?: { address?: string } };
        if (parsed.environment !== 'testnet' || typeof parsed.value?.address !== 'string') {
            throw new Error('the wallet export for anchoring is not a testnet account');
        }
        return new ConcordiumAnchors(AccountAddress.fromBase58(parsed.value.address), buildAccountSigner(parseWallet(text)));
    }

    async register(data: Uint8Array): Promise<string> {
        if (this.sender === null || this.signer === null) throw new Error('no account to anchor with: this reader was opened without one');
        const { nonce } = await this.client.getNextAccountNonce(this.sender);
        const transaction = Transaction.registerData({ data: new DataBlob(data.slice().buffer) })
            .addMetadata({ sender: this.sender, nonce, expiry: TransactionExpiry.fromDate(new Date(Date.now() + TRANSACTION_LIFETIME_MS)) })
            .build();
        const hash = await this.client.sendTransaction(await Transaction.signAndFinalize(transaction, this.signer));
        const { summary } = await this.client.waitForTransactionFinalization(hash);
        if (summary === null || summary.type !== 'accountTransaction' || summary.transactionType !== 'registerData') {
            throw new Error(`the anchor transaction ${String(hash)} was not accepted`);
        }
        return String(hash);
    }

    async registered(transaction: string): Promise<Uint8Array | null> {
        const status = await this.client.getBlockItemStatus(TransactionHash.fromHexString(transaction));
        if (status.status !== 'finalized') return null;
        const summary = status.outcome.summary;
        if (summary === null || summary.type !== 'accountTransaction' || summary.transactionType !== 'registerData') return null;
        return Uint8Array.from(Buffer.from(summary.dataRegistered.data, 'hex'));
    }
}
