// One call to Playdeck Market's escrow on Concordium TESTNET, signed with a test account, for a live check by hand.
//
//   node scripts/escrow-call.mjs open    --export <buyer export>  --contract 13339,0 --seller <account> --listing dl_… --amount <micro CCD> [--days 7]
//   node scripts/escrow-call.mjs deliver --export <seller export> --contract 13339,0 --id <deal id> --file <delivered file>   (or --hash <sha-256 hex>)
//   node scripts/escrow-call.mjs reject  --export <buyer export>  --contract 13339,0 --id <deal id>
//   node scripts/escrow-call.mjs release --export <buyer export>  --contract 13339,0 --id <deal id>
//   node scripts/escrow-call.mjs claim   --export <seller export> --contract 13339,0 --id <deal id>
//   node scripts/escrow-call.mjs refund  --export <buyer or seller export> --contract 13339,0 --id <deal id>
//   node scripts/escrow-call.mjs view    --contract 13339,0 --id <deal id>
//
// Every call is dry-run first, so a call the contract would refuse is named and never sent. The sender pays its own
// fee here (the app's calls are sponsored through the gate instead). The export's key is never printed.
import {
    AccountAddress,
    CcdAmount,
    ContractAddress,
    ContractEvent,
    Energy,
    Parameter,
    ReceiveName,
    ReturnValue,
    Transaction,
    TransactionExpiry,
    buildAccountSigner,
    parseWallet,
} from '@concordium/web-sdk';

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import {
    argumentsOf,
    CONTRACT_NAME,
    decodeDealView,
    decodeEvent,
    deliverParameterHex,
    errorName,
    idParameterHex,
    instanceOf,
    openParameterHex,
    testnetExport,
} from './escrow-codec.mjs';
import { client } from './lib/concordium.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Playdeck's default commission deadline. */
const DEFAULT_DAYS = 7;
const DRY_RUN_ENERGY = 30_000n;
/** Room above what the dry run used: the block time moves between the dry run and the real call. */
const ENERGY_MARGIN = 1_000n;
const TRANSACTION_LIFETIME_MS = 6 * 60 * 1000;
const EXPLORER = 'https://ccdexplorer.io/testnet';
// Matches a whole number written in digits.
const DIGITS = /^[0-9]+$/;

function fail(message) {
    console.error(`escrow-call: ${message}`);
    process.exit(1);
}

function whole(value, name) {
    if (value === undefined || !DIGITS.test(value)) fail(`--${name} must be a whole number`);
    return BigInt(value);
}

/** Runs the call on the node without sending it. Returns the energy it used, or exits with the contract's reason. */
async function dryRun(contract, entrypoint, parameterHex, invoker, amount) {
    const result = await client.invokeContract({
        contract: ContractAddress.create(contract.index, contract.subindex),
        method: ReceiveName.fromString(`${CONTRACT_NAME}.${entrypoint}`),
        parameter: Parameter.fromHexString(parameterHex),
        ...(invoker === undefined ? {} : { invoker: AccountAddress.fromBase58(invoker) }),
        amount: CcdAmount.fromMicroCcd(amount),
        energy: Energy.create(DRY_RUN_ENERGY),
    });
    if (result.tag === 'success') return result;
    const reason = result.reason;
    const said = reason?.tag === 'RejectedReceive' ? `${errorName(reason.rejectReason)} (${reason.rejectReason})` : (reason?.tag ?? 'no reason given');
    fail(`the escrow refuses ${entrypoint}: ${said}`);
}

function command() {
    try {
        const { named, words } = argumentsOf(process.argv.slice(2));
        return { named, action: words[0], contract: instanceOf(named.contract) };
    } catch (cause) {
        return fail(cause.message);
    }
}

const { named, action, contract } = command();
const ACTIONS = ['open', 'deliver', 'reject', 'release', 'claim', 'refund', 'view'];
if (!ACTIONS.includes(action)) fail(`the first word must be one of ${ACTIONS.join(', ')} (see the top of this file)`);

try {
    if (action === 'view') {
        const read = await dryRun(contract, 'view', idParameterHex(whole(named.id, 'id')), undefined, 0n);
        if (read.returnValue === undefined) fail('the escrow returned nothing');
        console.log(JSON.stringify(decodeDealView(ReturnValue.toHexString(read.returnValue)), null, 2));
        process.exit(0);
    }

    if (named.export === undefined) fail('--export <path to a testnet wallet export> is needed to send');
    const wallet = await testnetExport(named.export);
    let parameterHex;
    let amount = 0n;
    if (action === 'open') {
        if (named.seller === undefined || named.listing === undefined) fail('open needs --seller and --listing');
        amount = whole(named.amount, 'amount');
        const days = named.days === undefined ? BigInt(DEFAULT_DAYS) : whole(named.days, 'days');
        parameterHex = openParameterHex({ seller: named.seller, listing: named.listing, deadlineMs: Date.now() + Number(days) * DAY_MS });
    } else if (action === 'deliver') {
        if ((named.file === undefined) === (named.hash === undefined)) fail('deliver needs one of --file or --hash');
        const hashHex = named.hash ?? createHash('sha256').update(await readFile(named.file)).digest('hex');
        console.log(`delivering the file with SHA-256 ${hashHex}`);
        parameterHex = deliverParameterHex(whole(named.id, 'id'), hashHex);
    } else {
        parameterHex = idParameterHex(whole(named.id, 'id'));
    }

    const tried = await dryRun(contract, action, parameterHex, wallet.account, amount);
    const energy = tried.usedEnergy.value + ENERGY_MARGIN;
    const sender = AccountAddress.fromBase58(wallet.account);
    const { nonce } = await client.getNextAccountNonce(sender);
    const signable = Transaction.updateContract(
        {
            amount: CcdAmount.fromMicroCcd(amount),
            address: ContractAddress.create(contract.index, contract.subindex),
            receiveName: ReceiveName.fromString(`${CONTRACT_NAME}.${action}`),
            message: Parameter.fromHexString(parameterHex),
        },
        Energy.create(energy)
    )
        .addMetadata({ sender, nonce, expiry: TransactionExpiry.fromDate(new Date(Date.now() + TRANSACTION_LIFETIME_MS)) })
        .build();
    const sent = await client.sendTransaction(await Transaction.signAndFinalize(signable, buildAccountSigner(parseWallet(wallet.text))));
    const hash = String(sent);
    console.log(`${action} sent from ${wallet.account}: ${hash}, waiting until final`);
    const { summary } = await client.waitForTransactionFinalization(sent);
    if (summary?.transactionType === 'failed') fail(`${action} was rejected: ${JSON.stringify(summary.rejectReason)}`);
    // A contract that pays out logs before the transfer, so its events can sit in the Interrupted entry.
    const logged = (summary?.events ?? []).flatMap((event) =>
        (event?.tag === 'Updated' || event?.tag === 'Interrupted') && event.address.index === contract.index && event.address.subindex === contract.subindex ? event.events : []
    );
    for (const event of logged) console.log(JSON.stringify(decodeEvent(ContractEvent.toHexString(event))));
    console.log(`${EXPLORER}/transaction/${hash}`);
} catch (cause) {
    fail(cause instanceof Error ? cause.message : String(cause));
}
