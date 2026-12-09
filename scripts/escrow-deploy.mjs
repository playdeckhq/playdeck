// Deploys Playdeck Market's escrow (contracts/concordium/escrow) on Concordium TESTNET and makes one instance of it.
//
//   cargo concordium build --out contracts/concordium/escrow/concordium_out/module.wasm.v1   (in that folder: --out concordium_out/module.wasm.v1)
//   node scripts/escrow-deploy.mjs --export <path to a testnet wallet export>
//
// Prints the module reference, the instance address and both transaction hashes, and writes them to
// contracts/concordium/escrow/DEPLOYED.md. A module already on chain is not deployed again. The export's key signs
// the two transactions and is never printed. Testnet only: any other export is refused.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    AccountAddress,
    CcdAmount,
    ContractName,
    Energy,
    ModuleReference,
    Parameter,
    Transaction,
    TransactionExpiry,
    buildAccountSigner,
    parseWallet,
} from '@concordium/web-sdk';

import { argumentsOf, CONTRACT_NAME, testnetExport } from './escrow-codec.mjs';
import { client } from './lib/concordium.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ESCROW_DIR = join(here, '..', 'contracts', 'concordium', 'escrow');
const DEFAULT_MODULE = join(ESCROW_DIR, 'concordium_out', 'module.wasm.v1');
const DEPLOYED_FILE = join(ESCROW_DIR, 'DEPLOYED.md');
/** Init writes an empty map and a counter; this is far above what it uses. */
const INIT_ENERGY = 30_000n;
const TRANSACTION_LIFETIME_MS = 6 * 60 * 1000;
const EXPLORER = 'https://ccdexplorer.io/testnet';

function fail(message) {
    console.error(`escrow-deploy: ${message}`);
    process.exit(1);
}

/** Signs, sends and waits until final. Returns the hash and the summary; throws when the chain rejects it. */
async function sendFinal(built, sender, signer, what) {
    const { nonce } = await client.getNextAccountNonce(sender);
    const signable = built.addMetadata({ sender, nonce, expiry: TransactionExpiry.fromDate(new Date(Date.now() + TRANSACTION_LIFETIME_MS)) }).build();
    const hash = await client.sendTransaction(await Transaction.signAndFinalize(signable, signer));
    console.log(`  ${what}: sent ${String(hash)}, waiting until final`);
    const { summary } = await client.waitForTransactionFinalization(hash);
    if (summary?.transactionType === 'failed') throw new Error(`${what} was rejected: ${JSON.stringify(summary.rejectReason)}`);
    return { hash: String(hash), summary };
}

/** True when the node already has this module. */
async function onChain(moduleRef) {
    try {
        await client.getModuleSource(moduleRef);
        return true;
    } catch (cause) {
        // gRPC "not found" is the one answer that means "not deployed"; anything else is a real failure.
        if (cause?.code === 'NOT_FOUND' || cause?.code === 5) return false;
        throw cause;
    }
}

let named;
try {
    ({ named } = argumentsOf(process.argv.slice(2)));
} catch (cause) {
    fail(cause.message);
}
if (named.export === undefined) fail('usage: node scripts/escrow-deploy.mjs --export <path to a testnet wallet export> [--module <module.wasm.v1>]');

let wallet;
try {
    wallet = await testnetExport(named.export);
} catch (cause) {
    fail(`cannot use the wallet export: ${cause.code ?? cause.message}`);
}
const sender = AccountAddress.fromBase58(wallet.account);
const signer = buildAccountSigner(parseWallet(wallet.text));

const modulePath = named.module ?? DEFAULT_MODULE;
let source;
try {
    source = await readFile(modulePath);
} catch (cause) {
    fail(`cannot read the module at ${modulePath} (${cause.code ?? cause.message}); build it first with cargo concordium build`);
}
// A module's reference is the SHA-256 of the versioned module, which is the whole .wasm.v1 file.
const localRef = createHash('sha256').update(source).digest('hex');

console.log(`deploying ${CONTRACT_NAME} on Concordium testnet from ${wallet.account}`);
try {
    let moduleRef = ModuleReference.fromHexString(localRef);
    let deployTx = null;
    if (await onChain(moduleRef)) {
        console.log(`  module ${localRef} is already on chain; not deployed again`);
    } else {
        const deployed = await sendFinal(Transaction.deployModule({ source: new Uint8Array(source) }), sender, signer, 'deploy module');
        deployTx = deployed.hash;
        const chainRef = deployed.summary?.moduleDeployed?.contents;
        if (typeof chainRef === 'string' && chainRef !== localRef) {
            console.log(`  note: the chain names the module ${chainRef}, not ${localRef}; using the chain's`);
            moduleRef = ModuleReference.fromHexString(chainRef);
        }
    }

    const init = await sendFinal(
        Transaction.initContract(
            { amount: CcdAmount.zero(), moduleRef, initName: ContractName.fromString(CONTRACT_NAME), param: Parameter.empty() },
            Energy.create(INIT_ENERGY)
        ),
        sender,
        signer,
        'make instance'
    );
    const address = init.summary?.contractInitialized?.address;
    if (address === undefined) throw new Error('the init transaction is final but names no instance');
    const instance = `${address.index},${address.subindex}`;
    const ref = ModuleReference.toHexString(moduleRef);

    console.log('');
    console.log(`module reference  ${ref}`);
    console.log(`instance          <${instance}>   (set ESCROW_CONTRACT="${instance}" on the gate)`);
    console.log(`deploy tx         ${deployTx ?? 'none (module was already on chain)'}`);
    console.log(`init tx           ${init.hash}`);
    console.log(`explorer          ${EXPLORER}/contract/${address.index}/${address.subindex}`);

    const at = new Date().toISOString();
    await writeFile(
        DEPLOYED_FILE,
        [
            '# playdeck_escrow on Concordium testnet',
            '',
            `Written by scripts/escrow-deploy.mjs on ${at}.`,
            '',
            '| | |',
            '|---|---|',
            `| Network | testnet |`,
            `| Contract | \`${CONTRACT_NAME}\` |`,
            `| Instance | \`<${instance}>\` (gate setting \`ESCROW_CONTRACT="${instance}"\`) |`,
            `| Module reference | \`${ref}\` |`,
            `| Deploy transaction | ${deployTx === null ? 'none: the module was already on chain' : `[\`${deployTx}\`](${EXPLORER}/transaction/${deployTx})`} |`,
            `| Init transaction | [\`${init.hash}\`](${EXPLORER}/transaction/${init.hash}) |`,
            `| Deployed by | \`${wallet.account}\` |`,
            '',
        ].join('\n')
    );
    console.log(`written to ${DEPLOYED_FILE}`);
} catch (cause) {
    fail(cause instanceof Error ? cause.message : String(cause));
}
