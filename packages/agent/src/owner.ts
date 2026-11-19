import { readFile } from 'node:fs/promises';

import {
    AccountAddress,
    buildAccountSigner,
    CcdAmount,
    ConcordiumGRPCWebClient,
    ContractAddress,
    Energy,
    Parameter,
    parseWallet,
    ReceiveName,
    Transaction,
    TransactionExpiry,
} from '@concordium/web-sdk';

import type { BuiltCall } from './registry';

// The owner's side of linking: the Concordium account that signs the three registry calls. An owner signs in
// their own wallet. This file is the other way, for tests and demonstrations: a key file exported from a
// TESTNET wallet. A file from any other network is refused, so real funds are never signed for from a file.

const NODE_URL = 'https://grpc.testnet.concordium.com';
const NODE_PORT = 20000;
/** How long a signed call stays valid. Long enough for a slow node, short enough that a lost call cannot land late. */
const CALL_LIFETIME_MS = 6 * 60 * 1000;

export interface Owner {
    /** The owner's Concordium account. */
    account: string;
    /** Signs one call the registry service built, sends it, waits until it is final and returns the transaction hash. */
    send(call: BuiltCall): Promise<string>;
}

export async function ownerFromTestnetExport(file: string): Promise<Owner> {
    const text = await readFile(file, 'utf8');
    const parsed = JSON.parse(text) as { environment?: string; value?: { address?: string } };
    if (parsed.environment !== 'testnet' || typeof parsed.value?.address !== 'string') {
        throw new Error('the owner key file is not a testnet wallet export. On other networks the owner signs in their wallet');
    }
    const account = parsed.value.address;
    const signer = buildAccountSigner(parseWallet(text));
    const client = new ConcordiumGRPCWebClient(NODE_URL, NODE_PORT);

    return {
        account,
        async send(call) {
            const sender = AccountAddress.fromBase58(account);
            const { nonce } = await client.getNextAccountNonce(sender);
            const transaction = Transaction.updateContract(
                {
                    amount: CcdAmount.zero(),
                    address: ContractAddress.create(call.contract_address.index, call.contract_address.subindex),
                    receiveName: ReceiveName.fromString(call.receive_name),
                    message: Parameter.fromHexString(call.parameter_hex),
                },
                Energy.create(call.suggested_energy)
            )
                .addMetadata({ sender, nonce, expiry: TransactionExpiry.fromDate(new Date(Date.now() + CALL_LIFETIME_MS)) })
                .build();
            const hash = await client.sendTransaction(await Transaction.signAndFinalize(transaction, signer));
            const { summary } = await client.waitForTransactionFinalization(hash);
            // A call the chain accepted is a contract update. Anything else, a failure above all, was not accepted.
            if (summary === null || summary.type !== 'accountTransaction' || summary.transactionType !== 'update') {
                const why = summary !== null && summary.type === 'accountTransaction' && summary.transactionType === 'failed' ? `: ${JSON.stringify(summary.rejectReason, (_name, value: unknown) => (typeof value === 'bigint' ? value.toString() : value))}` : '';
                throw new Error(`${call.receive_name} was rejected by the chain in transaction ${String(hash)}${why}`);
            }
            return String(hash);
        },
    };
}
