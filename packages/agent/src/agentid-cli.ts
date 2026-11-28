import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';

import { privateKeyToAccount } from 'viem/accounts';

import {
    AgentIdError,
    BNB_CHAIN,
    BNB_TEST_NETWORK,
    createKeyFetch,
    generateEvmAgentKey,
    keyStatus,
    prepareBind,
    prepareRelease,
    previewOf,
    walletExecute,
    walletPreview,
    type LedgerCall,
    type LedgerOptions,
    type RunWallet,
} from './agentid';
import { readPrivateKey } from './keysource';
import { evmSigner } from './signer';

// `linkgate agent-id`: the holder of an Agent ID stands behind an agent's own key with one call on BNB Chain.
// Every step shows the call before anything is sent, and the sending is done by the holder's own wallet tool,
// only after a person typed yes at a terminal.

export const AGENT_ID_USAGE = `  linkgate agent-id keygen --out <file>
                    makes a key for the agent on this machine, readable by you only, and prints its address
  linkgate agent-id bind --key env:NAME|file:path --owner <address of the wallet that holds the Agent ID>
                [--ledger <address>] [--chain 97|56] [--rpc <url,url>] [--days <1 to 30>] [--json] [--send]
                    builds and signs the request that binds the key to its holder, and shows the one call it makes.
                    Nothing is sent without --send, and then only after you type yes at the wallet's own preview
  linkgate agent-id status <key address> [--ledger <address>] [--chain 97|56] [--rpc <url,url>] [--json]
  linkgate agent-id release <key address> --owner <address> [--ledger <address>] [--chain 97|56] [--json] [--send]
                    switches the key off: its holder stops standing behind it
  linkgate agent-id fetch <url> --key env:NAME|file:path [--data <request body, sent with POST>]
                    one request signed with the agent key and no badge: a gate that takes Agent ID holders reads the
                    ledger to see who stands behind the key
                    LINKGATE_AGENT_ID_LEDGER and LINKGATE_AGENT_ID_CHAIN set the ledger and the chain once`;

/** How much of an answer is printed. An answer is for reading, not for filling a terminal. */
const ANSWER_SHOWN = 4_000;

/** What the command needs from the outside. Tests pass their own. */
export interface AgentIdCommandIo {
    print: (line: string) => void;
    env: Record<string, string | undefined>;
    /** Starts the holder's wallet tool and returns what it printed. */
    runWallet: RunWallet;
    /** Asks the person at the terminal one question. `null` when nobody is there to answer. */
    ask: ((question: string) => Promise<string>) | null;
    fetch?: typeof fetch;
    /** Sends the signed request of `agent-id fetch`. */
    send?: typeof fetch;
}

const VALUE_FLAGS = ['out', 'key', 'owner', 'ledger', 'chain', 'rpc', 'days', 'data'];
const SWITCHES = ['json', 'send'];

function parsed(args: string[]): { values: Map<string, string>; set: Set<string>; rest: string[] } {
    const values = new Map<string, string>();
    const set = new Set<string>();
    const rest: string[] = [];
    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index] ?? '';
        if (!arg.startsWith('--')) rest.push(arg);
        else if (SWITCHES.includes(arg.slice(2))) set.add(arg.slice(2));
        else {
            const value = args[index + 1];
            if (!VALUE_FLAGS.includes(arg.slice(2)) || value === undefined || value.startsWith('--')) throw new AgentIdError(`unknown or incomplete option ${arg}`);
            values.set(arg.slice(2), value);
            index += 1;
        }
    }
    return { values, set, rest };
}

function need(values: Map<string, string>, name: string): string {
    const value = values.get(name)?.trim();
    if (value === undefined || value === '') throw new AgentIdError(`--${name} is required`);
    return value;
}

function ledgerFrom(values: Map<string, string>, io: AgentIdCommandIo): LedgerOptions {
    const ledger = values.get('ledger') ?? io.env.LINKGATE_AGENT_ID_LEDGER;
    if (ledger === undefined || ledger === '') throw new AgentIdError('name the ledger with --ledger or LINKGATE_AGENT_ID_LEDGER');
    // The test network unless told otherwise: a first try should not be able to cost anything.
    const chainId = Number(values.get('chain') ?? io.env.LINKGATE_AGENT_ID_CHAIN ?? BNB_TEST_NETWORK);
    const endpoints = values.get('rpc')?.split(',').map((endpoint) => endpoint.trim()).filter((endpoint) => endpoint !== '');
    return { ledger, chainId, ...(endpoints === undefined || endpoints.length === 0 ? {} : { endpoints }), ...(io.fetch === undefined ? {} : { fetch: io.fetch }) };
}

/**
 * Shows the call, and with `--send` takes it through the holder's wallet: the wallet's own preview first, then
 * a typed yes, then the send. Each of the three can stop it.
 */
async function showAndMaybeSend(call: LedgerCall, set: Set<string>, io: AgentIdCommandIo): Promise<void> {
    if (set.has('json') && !set.has('send')) return io.print(JSON.stringify(call, null, 2));
    io.print(previewOf(call));
    if (!set.has('send')) {
        io.print('\nNothing was sent. To send it, the holder runs this again with --send, or hands the call to their own wallet:');
        io.print(
            call.chainId === BNB_CHAIN
                ? `  baw contract-call preview --binanceChainId 56 --from ${call.from} --to ${call.to} --value 0 --inputData ${call.data} --json`
                : `  to ${call.to}, value 0, data as above, from ${call.from}`
        );
        return;
    }
    if (!call.simulated.ok) throw new AgentIdError(`not sent: the call would fail. ${call.simulated.reason}`);
    // A yes belongs to a person. With no terminal there is nobody to give it, whatever a script pipes in.
    if (io.ask === null) throw new AgentIdError('not sent: --send needs a person at a terminal to say yes');
    const preview = await walletPreview(call, io.runWallet);
    io.print("\nThe wallet's own preview of this call:");
    io.print(JSON.stringify(preview.answer, null, 2));
    const said = (await io.ask('\nSend this call from your wallet? Type yes to send, anything else to stop: ')).trim().toLowerCase();
    if (said !== 'yes') return io.print('Stopped. Nothing was sent.');
    const sent = await walletExecute(preview, io.runWallet);
    io.print(sent.transaction === null ? `The wallet answered ${sent.status}${sent.message === null ? '' : `: ${sent.message}`}` : `Sent. Transaction ${sent.transaction}`);
    io.print(`Check it took effect: linkgate agent-id status ${call.key} --ledger ${call.to} --chain ${call.chainId}`);
}

export async function runAgentId(args: string[], io: AgentIdCommandIo): Promise<void> {
    const [step, ...others] = args;
    const { values, set, rest } = parsed(others);
    if (step === 'keygen') {
        const path = resolve(need(values, 'out'));
        const made = await generateEvmAgentKey(path).catch((cause: unknown) => {
            if (cause instanceof Error && 'code' in cause && cause.code === 'EEXIST') throw new AgentIdError(`${path} already exists. A key is never written over`);
            throw cause;
        });
        io.print(`agent key address  ${made.address}`);
        io.print(`\nThe private key is in ${made.path}, readable by you only. Keep it there; it is not shown.`);
        io.print(`Have the holder of an Agent ID stand behind it:\n  linkgate agent-id bind --key file:${made.path} --owner <the holder's wallet address>`);
        return;
    }
    if (step === 'bind') {
        const account = privateKeyToAccount(await readPrivateKey(need(values, 'key'), io.env));
        const days = values.get('days');
        const call = await prepareBind({ ...ledgerFrom(values, io), account, owner: need(values, 'owner'), ...(days === undefined ? {} : { deadlineDays: Number(days) }) });
        return showAndMaybeSend(call, set, io);
    }
    if (step === 'status') {
        const [key] = rest;
        if (key === undefined || rest.length !== 1) throw new AgentIdError('status takes one key address');
        const status = await keyStatus(key, ledgerFrom(values, io));
        if (set.has('json')) return io.print(JSON.stringify(status, null, 2));
        const credential = status.credential === 'agent-id' ? 'an Agent ID' : 'the test stand-in for Agent ID';
        if (status.owner === null) io.print(`Nobody stands behind ${status.key} on this ledger.`);
        else io.print(status.verified ? `${status.owner} stands behind ${status.key} and holds ${credential}.` : `${status.owner} bound ${status.key} but does not hold ${credential} now. Gates turn the key away.`);
        io.print(`Read from the ledger ${status.ledger} on chain ${status.chainId}.`);
        return;
    }
    if (step === 'release') {
        const [key] = rest;
        if (key === undefined || rest.length !== 1) throw new AgentIdError('release takes one key address');
        return showAndMaybeSend(await prepareRelease(key, need(values, 'owner'), ledgerFrom(values, io)), set, io);
    }
    if (step === 'fetch') {
        const [url] = rest;
        if (url === undefined || rest.length !== 1) throw new AgentIdError('fetch takes one address');
        const account = privateKeyToAccount(await readPrivateKey(need(values, 'key'), io.env));
        const chainId = Number(values.get('chain') ?? io.env.LINKGATE_AGENT_ID_CHAIN ?? BNB_TEST_NETWORK);
        const data = values.get('data');
        const keyFetch = createKeyFetch({ signer: evmSigner(account, chainId), ...(io.send === undefined ? {} : { fetch: io.send }) });
        const response = await keyFetch(url, data === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: data });
        io.print(`signed as ${account.address.toLowerCase()}  ${response.status}`);
        io.print((await response.text()).slice(0, ANSWER_SHOWN));
        if (!response.ok) throw new AgentIdError(`the server answered ${response.status}`);
        return;
    }
    throw new AgentIdError(`agent-id takes keygen, bind, status, release or fetch\n\n${AGENT_ID_USAGE}`);
}

/** The command as a person runs it: the wallet tool on this machine, and a question only a terminal can answer. */
export function terminalIo(): AgentIdCommandIo {
    const runWallet: RunWallet = (args) =>
        new Promise((done, failed) => {
            execFile('baw', args, { timeout: 120_000 }, (error, stdout) => {
                // The wallet tool answers a refusal in JSON on standard output and a non-zero exit. That answer is
                // worth more than the exit code, so it is handed on whenever there is one.
                if (stdout.trim() !== '') done(stdout);
                else failed(new AgentIdError(error !== null && 'code' in error && error.code === 'ENOENT' ? 'the wallet tool (baw) is not installed on this machine' : `the wallet tool gave no answer${error === null ? '' : `: ${error.message}`}`));
            });
        });
    const ask =
        process.stdin.isTTY === true && process.stdout.isTTY === true
            ? async (question: string): Promise<string> => {
                  const terminal = createInterface({ input: process.stdin, output: process.stdout });
                  try {
                      return await terminal.question(question);
                  } finally {
                      terminal.close();
                  }
              }
            : null;
    return { print: (line) => console.log(line), env: process.env, runWallet, ask };
}
