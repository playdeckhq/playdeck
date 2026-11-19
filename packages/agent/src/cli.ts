// linkgate: give an agent on another chain a verified owner on Concordium, and check any agent's badge.
//
//   linkgate link --key env:AGENT_PRIVATE_KEY --chain eip155:84532 --name "Research bot" \
//                 --description "Finds and summarises papers." --card-url https://bot.example/agent-card.json \
//                 --owner-key-file ./testnet-owner.export
//   linkgate verify <badge or agent number> [--json]
//   linkgate call https://persona.example/a2a --key env:AGENT_PRIVATE_KEY --chain eip155:84532 --badge <badge> \
//                 [--data '{"jsonrpc":"2.0", ...}']
//
// Testnet only. The owner signs with a testnet wallet export for now: signing in the owner's own wallet is the
// next step for this tool, and is how the Playdeck app already does it.
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { checkAgent, ServiceReader, type CheckLine } from '@linkgate/core';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { privateKeyToAccount } from 'viem/accounts';

import { createAgentFetch } from './fetch';
import { readPrivateKey, readSolanaSecretKey } from './keysource';
import { ethereumAgentKey, link, LinkError, solanaAgentKey, switchOff, waitUntilHosted, type AgentKey } from './link';
import { createAdaptor } from './mcp';
import { ownerFromTestnetExport } from './owner';
import { field, registryService } from './registry';
import { evmSigner, solanaSigner, type AgentSigner } from './signer';

const USAGE = `usage:
  linkgate link --key env:NAME|file:path --chain eip155:<id>|solana:<genesis> --name <name> --description <text>
                --card-url https://<where the card will be served> --owner-key-file <testnet wallet export>
                [--service-url https://<where the agent takes requests>] [--card-out ./agent-card.json]
  linkgate verify <badge or agent number> [--json]
  linkgate off <badge or agent number> --owner-key-file <testnet wallet export> --yes
                    switches the agent off for good: every gate turns it away afterwards
  linkgate call <url> --key env:NAME|file:path --chain eip155:<id>|solana:<genesis> --badge <badge> [--data <request body, sent with POST>]
  linkgate mcp      an MCP server on standard input and output, set up by LINKGATE_AGENT_KEY (env:NAME or file:path),
                    LINKGATE_CHAIN, LINKGATE_BADGE and, to narrow where it may call, LINKGATE_ALLOWED_HOSTS`;

// Matches a CAIP-2 id of an Ethereum-style chain: "eip155:" followed by the chain's number.
const EVM_CHAIN = /^eip155:[1-9][0-9]{0,17}$/;
// Matches a CAIP-2 id of a Solana network: "solana:" followed by the first 32 base58 characters of its genesis hash.
const SOLANA_CHAIN = /^solana:[1-9A-HJ-NP-Za-km-z]{32}$/;

const WHICH_CHAINS = '--chain is eip155:<id> for an Ethereum-style chain, for example eip155:84532, or solana:<genesis> for a Solana network';

/** The agent's key in both of its uses, read from where `--key` says: for linking, and for signing requests. */
async function agentKey(chain: string, source: string): Promise<{ key: AgentKey; signer: AgentSigner }> {
    if (EVM_CHAIN.test(chain)) {
        const account = privateKeyToAccount(await readPrivateKey(source));
        return { key: ethereumAgentKey(account), signer: evmSigner(account, Number(chain.slice('eip155:'.length))) };
    }
    if (SOLANA_CHAIN.test(chain)) {
        const secret = await readSolanaSecretKey(source);
        // The pattern above has just shown the text to be "solana:" and a reference, which is what the type asks for.
        return { key: solanaAgentKey(secret), signer: solanaSigner(secret, chain as `solana:${string}`) };
    }
    throw new UsageError(WHICH_CHAINS);
}

const WHAT_A_CHECK_MEANS: Record<CheckLine['id'], string> = {
    agent_found: 'the agent is in the Agent Registry',
    agent_active: 'the agent is active',
    key_linked: 'the agent names a key',
    binding_active: 'the key is bound in the Key Registry',
    same_owner: 'the key and the agent have the same owner',
    card_hash: 'the Agent Card matches the hash on chain',
};

class UsageError extends Error {}

/** Reads `--name value` pairs. A flag that is not expected, or has no value, is a mistake worth stopping for. */
function flags(args: string[], known: string[], switches: string[] = []): { values: Map<string, string>; set: Set<string>; rest: string[] } {
    const values = new Map<string, string>();
    const set = new Set<string>();
    const rest: string[] = [];
    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index] ?? '';
        if (!arg.startsWith('--')) {
            rest.push(arg);
            continue;
        }
        const name = arg.slice(2);
        if (switches.includes(name)) {
            set.add(name);
            continue;
        }
        const value = args[index + 1];
        if (!known.includes(name) || value === undefined || value.startsWith('--')) throw new UsageError(`unknown or incomplete option ${arg}`);
        values.set(name, value);
        index += 1;
    }
    return { values, set, rest };
}

function required(values: Map<string, string>, name: string): string {
    const value = values.get(name)?.trim();
    if (value === undefined || value === '') throw new UsageError(`--${name} is required`);
    return value;
}

async function runLink(args: string[]): Promise<void> {
    const { values } = flags(args, ['key', 'chain', 'name', 'description', 'card-url', 'owner-key-file', 'service-url', 'card-out']);
    const chain = required(values, 'chain');
    const cardUrl = required(values, 'card-url');
    const serviceUrl = values.get('service-url');
    const cardOut = resolve(values.get('card-out') ?? 'agent-card.json');

    const { key: agent } = await agentKey(chain, required(values, 'key'));
    const owner = await ownerFromTestnetExport(required(values, 'owner-key-file'));
    const registry = registryService();

    console.log(`agent key  ${agent.address} (${chain})`);
    console.log(`owner      ${owner.account} (Concordium testnet)\n`);
    const linked = await link({
        agent,
        chain,
        owner,
        registry,
        card: { name: required(values, 'name'), description: required(values, 'description'), url: cardUrl, ...(serviceUrl === undefined ? {} : { serviceUrl }) },
        saveCard: async (text) => {
            await writeFile(cardOut, text);
            console.log(`        card written to ${cardOut}. Serve exactly this file at ${cardUrl}`);
        },
        waitUntilHosted,
        log: (line) => console.log(line),
    });

    const check = await registry.call('check_badge', { id: linked.badge });
    const valid = typeof check === 'object' && check !== null && 'badge_valid' in check && check.badge_valid === true;
    console.log(`\nagent ${linked.tokenId}, badge ${linked.badge}`);
    console.log(valid ? "Concordium's registry service says the badge is valid." : `Concordium's registry service does not call the badge valid yet: ${JSON.stringify(field(check, 'issues') ?? check).slice(0, 300)}`);
    console.log(`\nGive the agent its badge:\n  LINKGATE_BADGE=${linked.badge}\nCheck it any time:\n  linkgate verify ${linked.badge}`);
}

/** How much of an answer is printed. A call made by hand is a look at the answer, not a download. */
const ANSWER_SHOWN = 600;

async function runCall(args: string[]): Promise<void> {
    const { values, rest } = flags(args, ['key', 'chain', 'badge', 'data']);
    const [url] = rest;
    if (url === undefined || rest.length !== 1) throw new UsageError('call takes one address');
    const { signer } = await agentKey(required(values, 'chain'), required(values, 'key'));
    const data = values.get('data');

    // Each request that leaves is shown, so it can be seen that proof is given only once the server asks for it.
    const shown: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        const proven = request.headers.has('Agent-Badge');
        const response = await fetch(request);
        const asked = response.status === 401 && response.headers.has('Agent-Proof-Required');
        console.log(`${proven ? 'with proof' : 'plain     '}  ${response.status}${asked ? '  the server asks who is calling' : ''}`);
        return response;
    };
    const agentFetch = createAgentFetch({ signer, badge: required(values, 'badge'), fetch: shown });
    const response = await agentFetch(url, data === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: data });
    console.log((await response.text()).slice(0, ANSWER_SHOWN));
    if (!response.ok) process.exitCode = 1;
}

/**
 * The adaptor, speaking MCP on standard input and output. Its settings come from the environment, because the
 * program that starts it is an agent's host, not a person at a prompt. Standard output belongs to the protocol,
 * so nothing else is ever written there.
 */
async function runMcp(): Promise<void> {
    const setting = (name: string): string => {
        const value = process.env[name]?.trim();
        if (value === undefined || value === '') throw new UsageError(`${name} is not set`);
        return value;
    };
    const { signer } = await agentKey(setting('LINKGATE_CHAIN'), setting('LINKGATE_AGENT_KEY'));
    const allowedHosts = (process.env['LINKGATE_ALLOWED_HOSTS'] ?? '')
        .split(',')
        .map((host) => host.trim().toLowerCase())
        .filter((host) => host !== '');
    const adaptor = createAdaptor({ signer, badge: setting('LINKGATE_BADGE'), allowedHosts });
    await adaptor.connect(new StdioServerTransport());
    console.error(`linkgate: serving agent ${signer.address} (${signer.chain}) over MCP`);
}

async function runOff(args: string[]): Promise<void> {
    const { values, set, rest } = flags(args, ['owner-key-file'], ['yes']);
    const [reference] = rest;
    if (reference === undefined || rest.length !== 1) throw new UsageError('off takes one badge or agent number');
    // Revoking cannot be undone, so it is never done on the strength of one mistyped command.
    if (!set.has('yes')) throw new UsageError(`switching an agent off cannot be undone. Add --yes to switch off ${reference}`);
    const owner = await ownerFromTestnetExport(required(values, 'owner-key-file'));
    const done = await switchOff({ reference, owner, registry: registryService() });
    console.log(done.transaction === null ? `agent ${done.tokenId} was already off` : `agent ${done.tokenId} switched off in transaction ${done.transaction}`);
}

async function runVerify(args: string[]): Promise<void> {
    const { set, rest } = flags(args, [], ['json']);
    const [query] = rest;
    if (query === undefined || rest.length !== 1) throw new UsageError('verify takes one badge or agent number');
    const check = await checkAgent(new ServiceReader(), query);
    if (set.has('json')) {
        // An agent's number is a bigint, which JSON has no form for. It is written as digits.
        console.log(JSON.stringify(check, (_name, value: unknown) => (typeof value === 'bigint' ? value.toString() : value), 2));
    } else {
        console.log(`${query}: ${check.level.replace('_', ' ')}`);
        if (check.agent !== undefined) console.log(`  agent ${check.agent.tokenId}, owner ${check.agent.ownerAccount}`);
        for (const line of check.lines) {
            const mark = line.ok === true ? 'yes' : line.ok === false ? 'NO ' : '-  ';
            console.log(`  ${mark}  ${WHAT_A_CHECK_MEANS[line.id]}${line.detail === undefined ? '' : ` (${line.detail})`}`);
        }
    }
    if (check.level !== 'verified') process.exitCode = 1;
}

const [command, ...args] = process.argv.slice(2);
try {
    if (command === 'link') await runLink(args);
    else if (command === 'verify') await runVerify(args);
    else if (command === 'off') await runOff(args);
    else if (command === 'call') await runCall(args);
    else if (command === 'mcp') await runMcp();
    else throw new UsageError(command === undefined || command === 'help' ? '' : `unknown command ${command}`);
} catch (cause) {
    if (cause instanceof UsageError) {
        console.error(cause.message === '' ? USAGE : `${cause.message}\n\n${USAGE}`);
        process.exit(2);
    }
    // A link that stopped says why in plain words. Anything else is shown as it is.
    console.error(cause instanceof LinkError ? `stopped: ${cause.message}` : cause instanceof Error ? cause.message : cause);
    process.exit(1);
}
