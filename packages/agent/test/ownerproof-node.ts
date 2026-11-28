import { readFileSync } from 'node:fs';

import { AccountAddress, BlockHash, type ConcordiumGRPCClient } from '@concordium/web-sdk';

import type { OwnerProofRecord } from '../src';

// A real owner-proof round, made on Concordium testnet on 21 Nov 2026 by the gate's own code, with the public
// test identity of Concordium's SDK tests in the wallet's place. `chain` holds what the node answered about it
// then, so the tests can replay the node without calling it.

interface AnchorOnChain {
    block: string;
    at: string;
    data: string;
}

const read = (name: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

export const testnetRecord = (): OwnerProofRecord => read('owner-proof-testnet.json') as OwnerProofRecord;

const chain = read('owner-proof-testnet.chain.json') as {
    global: unknown;
    request: AnchorOnChain;
    record: AnchorOnChain;
    account: string;
    credential: { policy: { validTo: string; createdAt: string } };
};

export const TESTNET_PROVER = chain.account;

export interface NodeOptions {
    /** Transactions the node has not seen. */
    missing?: string[];
    /** The credential's last valid month, as YYYYMM, when the test needs it to have run out. */
    validTo?: string;
}

/**
 * A node that answers the handful of questions the check asks, from the recording. It is not a whole client, so
 * it is handed over as one by a cast: the check uses nothing else of it.
 */
export function recordedNode(options: NodeOptions = {}): ConcordiumGRPCClient {
    const record = testnetRecord();
    const anchors = new Map([
        [record.anchors.request, chain.request],
        [record.anchors.record, chain.record],
    ]);
    const node = {
        async getBlockItemStatus(transaction: { toString(): string }) {
            const anchor = anchors.get(String(transaction));
            if (anchor === undefined || options.missing?.includes(String(transaction)) === true) return { status: 'received' };
            return {
                status: 'finalized',
                outcome: {
                    blockHash: BlockHash.fromHexString(anchor.block),
                    summary: { type: 'accountTransaction', transactionType: 'registerData', dataRegistered: { data: anchor.data } },
                },
            };
        },
        async getBlockInfo(block?: BlockHash.Type) {
            const anchor = [...anchors.values()].find((entry) => block !== undefined && entry.block === String(block));
            return { blockSlotTime: new Date(anchor?.at ?? chain.record.at) };
        },
        async getCryptographicParameters() {
            return chain.global;
        },
        async getAccountInfo() {
            const contents = { ...chain.credential, policy: { ...chain.credential.policy, validTo: options.validTo ?? chain.credential.policy.validTo } };
            return { accountAddress: AccountAddress.fromBase58(chain.account), accountCredentials: { 0: { v: 0, value: { type: 'normal', contents } } } };
        },
    };
    return node as unknown as ConcordiumGRPCClient;
}
