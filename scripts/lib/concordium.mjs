// Shared by the testnet scripts: one way to ask Concordium's registry service to build a contract call, and one
// way to sign such a call with a local test key and send it. Testnet only.
import {
    AccountAddress,
    CcdAmount,
    ConcordiumGRPCWebClient,
    ContractAddress,
    Energy,
    Parameter,
    ReceiveName,
    Transaction,
    TransactionExpiry,
} from '@concordium/web-sdk';

export const NETWORK = 'testnet';
const REGISTRY_SERVICE = 'https://agent-registry-mcp.concordium.com/mcp';
const NODE_URL = 'https://grpc.testnet.concordium.com';
const NODE_PORT = 20000;
const TRANSACTION_LIFETIME_MS = 6 * 60 * 1000;

export const client = new ConcordiumGRPCWebClient(NODE_URL, NODE_PORT);

/** Calls one tool of the registry service and returns its JSON result. */
export async function registry(tool, args) {
    const response = await fetch(REGISTRY_SERVICE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: { network: NETWORK, ...args } } }),
    });
    if (!response.ok) throw new Error(`registry service answered ${response.status} for ${tool}`);
    const raw = await response.text();
    // The service may wrap its reply as a server-sent event: the JSON then follows "data:".
    const line = raw.split('\n').find((entry) => entry.startsWith('data:'));
    const envelope = JSON.parse(line === undefined ? raw : line.slice('data:'.length));
    if (envelope.error !== undefined) throw new Error(`${tool} failed: ${envelope.error.message}`);
    const text = envelope.result?.content?.[0]?.text;
    if (typeof text !== 'string') throw new Error(`${tool} returned no content`);
    if (envelope.result.isError === true) throw new Error(`${tool} failed: ${text.slice(0, 300)}`);
    return JSON.parse(text);
}

/**
 * Signs and sends one contract call that the registry service built, waits until it is final and returns the
 * transaction hash. Throws when the chain rejects the call.
 */
export async function send(built, owner, signer) {
    const sender = AccountAddress.fromBase58(owner);
    const { nonce } = await client.getNextAccountNonce(sender);
    const transaction = Transaction.updateContract(
        {
            amount: CcdAmount.zero(),
            address: ContractAddress.create(built.contract_address.index, built.contract_address.subindex),
            receiveName: ReceiveName.fromString(built.receive_name),
            message: Parameter.fromHexString(built.parameter_hex),
        },
        Energy.create(built.suggested_energy)
    )
        .addMetadata({ sender, nonce, expiry: TransactionExpiry.fromDate(new Date(Date.now() + TRANSACTION_LIFETIME_MS)) })
        .build();
    const signed = await Transaction.signAndFinalize(transaction, signer);
    const hash = await client.sendTransaction(signed);
    const outcome = await client.waitForTransactionFinalization(hash);
    const summary = outcome.summary;
    if (summary.type === 'accountTransaction' && summary.transactionType === 'failed') {
        throw new Error(`${built.receive_name} was rejected: ${JSON.stringify(summary.rejectReason)}`);
    }
    return String(hash);
}
