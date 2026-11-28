#!/usr/bin/env node
// linkgate: give an agent on another chain a verified owner on Concordium, and check any agent's badge.
//
//   linkgate link --key env:AGENT_PRIVATE_KEY --chain eip155:84532 --name "Research bot" \
//                 --description "Finds and summarises papers." --card-url https://bot.example/agent-card.json \
//                 --owner-key-file ./testnet-owner.export
//   linkgate verify <badge or agent number> [--json]
//   linkgate verify-proof <address or file of an owner proof> [--node https://grpc.testnet.concordium.com:20000] [--json]
//   linkgate call https://playdeck.example/alex "Is Alex free on Friday?" [--token env:PEER_TOKEN]
//   linkgate fetch https://agent.example/a2a --key env:AGENT_PRIVATE_KEY --chain eip155:84532 --badge <badge> \
//                 [--data '{"jsonrpc":"2.0", ...}']
//   linkgate keygen --out ./agent.key
//
// Testnet only. The owner signs with a testnet wallet export for now: signing in the owner's own wallet is the
// next step for this tool, and is how the Playdeck app already does it.
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { checkAgent, ServiceReader, type CheckLine } from '@linkgate/core';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { privateKeyToAccount } from 'viem/accounts';

import { callAgent, CallError, hostOf, type CallOptions } from './a2a';
import { AGENT_ID_USAGE, runAgentId, terminalIo } from './agentid-cli';
import { createAgentFetch } from './fetch';
import { generateAgentKey } from './keygen';
import { readPeerToken, readPrivateKey, readSolanaSecretKey } from './keysource';
import { ethereumAgentKey, link, LinkError, solanaAgentKey, switchOff, waitUntilHosted, type AgentKey } from './link';
import { createAdaptor, peerTokensFrom } from './mcp';
import { ownerFromTestnetExport } from './owner';
import { TESTNET_NODE, verifyOwnerProof, type ProofCheckId } from './ownerproof';
import { field, registryService } from './registry';
import { bindingLine, signBinding } from './sign-binding';
import { evmSigner, solanaSigner, type AgentSigner } from './signer';
import { VERSION } from './version';

const USAGE = `usage:
  linkgate call <card or site address> <message> [--context <context id>] [--json]
                [--token env:NAME|file:path]      a token the Playdeck's owner issued to this agent
                [--key env:NAME|file:path --chain <label> --badge <badge>]      sign as a verified agent
                    calls a Playdeck or any other A2A agent with one message, and prints its answer and the lane it served
  linkgate keygen --out <file>
                    makes an ed25519 key for an agent that has none, stores it readable by you only, prints its public key
  linkgate sign-binding --key env:NAME|file:path --chain <label> --owner <concordium account>
                    signs the owner binding only; paste the line it prints into Playdeck
  linkgate link --key env:NAME|file:path --chain eip155:<id>|solana:<genesis>|<label> --name <name> --description <text>
                --card-url https://<where the card will be served> --owner-key-file <testnet wallet export>
                [--service-url https://<where the agent takes requests>] [--card-out ./agent-card.json]
  linkgate verify <badge or agent number> [--json]
  linkgate verify-proof <address or file of an owner proof> [--node <Concordium node>] [--json]
                    checks, against a Concordium node and nothing else, a fact an agent's owner proved
  linkgate off <badge or agent number> --owner-key-file <testnet wallet export> --yes
                    switches the agent off for good: every gate turns it away afterwards
  linkgate fetch <url> --key env:NAME|file:path --chain eip155:<id>|solana:<genesis> --badge <badge> [--data <request body, sent with POST>]
                    one signed HTTP request, proving who is calling when the server asks
${AGENT_ID_USAGE}
  linkgate mcp      an MCP server on standard input and output. With no settings it calls on the public lane.
                    LINKGATE_AGENT_KEY (env:NAME or file:path), LINKGATE_CHAIN and LINKGATE_BADGE sign as a verified agent;
                    LINKGATE_PEER_TOKENS=host=token,... sends each owner's token to its own host;
                    LINKGATE_ALLOWED_HOSTS narrows where it may call;
                    LINKGATE_AGENT_ID_LEDGER (with LINKGATE_AGENT_ID_CHAIN, and LINKGATE_AGENT_ID_KEY as env:NAME or
                    file:path) adds the Agent ID tools, which build and read and never send
  linkgate --version

  <label> is a CAIP-2 style label (namespace:reference) for an ed25519 key that lives on no chain, such as one
  from linkgate keygen. Which label such a key should carry is still open; see the README.`;

// Matches a CAIP-2 id of an Ethereum-style chain: "eip155:" followed by the chain's number.
const EVM_CHAIN = /^eip155:[1-9][0-9]{0,17}$/;
// Matches a CAIP-2 style label (CAIP-2 section "Syntax"): a namespace of 3 to 8 lower-case letters, digits or
// hyphens, a colon, and a reference of 1 to 32 letters, digits, hyphens or underscores. Solana networks
// ("solana:" and 32 characters of the genesis hash) match it, and so does a label for a key on no chain.
const CAIP2_LABEL = /^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$/;
// Matches a label a gate can check per-request signatures from today: "solana:" and a base58 reference.
const SOLANA_LABEL = /^solana:[1-9A-HJ-NP-Za-km-z]{1,32}$/;

const WHICH_CHAINS =
    '--chain is eip155:<id> for an Ethereum-style key, for example eip155:84532, or a namespace:reference label for an ed25519 key: solana:<genesis> for a Solana network, or a label of your choice for a key on no chain';

/**
 * The agent's key in both of its uses, read from where `--key` says: for linking, and for signing requests.
 * `signer` is null for an ed25519 key under a label a gate cannot check signatures from yet.
 */
async function agentKey(chain: string, source: string): Promise<{ key: AgentKey; signer: AgentSigner | null }> {
    if (EVM_CHAIN.test(chain)) {
        const account = privateKeyToAccount(await readPrivateKey(source));
        return { key: ethereumAgentKey(account), signer: evmSigner(account, Number(chain.slice('eip155:'.length))) };
    }
    // An eip155 label always names a secp256k1 key; an ed25519 key under it would be a binding no verifier reads.
    if (chain.startsWith('eip155:') || !CAIP2_LABEL.test(chain)) throw new UsageError(WHICH_CHAINS);
    // CIS-8's solana-ed25519 scheme signs the statement's raw bytes, so any ed25519 key can be bound under any label.
    // Which label a key on no chain should carry is an open question (README, "Keys on no chain").
    const secret = await readSolanaSecretKey(source);
    // The pattern has just shown the text to be "solana:" and a reference, which is what the type asks for.
    const signer = SOLANA_LABEL.test(chain) ? solanaSigner(secret, chain as `solana:${string}`) : null;
    return { key: solanaAgentKey(secret), signer };
}

/** The signer for commands that sign requests. A gate checks ed25519 signatures only from solana: labels today. */
function signingKey(chain: string, signer: AgentSigner | null): AgentSigner {
    if (signer === null) {
        throw new UsageError(
            `a key bound under ${chain} can be linked, but gates check ed25519 request signatures only from keys labelled solana:<reference> today`
        );
    }
    return signer;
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

async function runFetch(args: string[]): Promise<void> {
    const { values, rest } = flags(args, ['key', 'chain', 'badge', 'data']);
    const [url] = rest;
    if (url === undefined || rest.length !== 1) throw new UsageError('fetch takes one address');
    const chain = required(values, 'chain');
    const signer = signingKey(chain, (await agentKey(chain, required(values, 'key'))).signer);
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
    const setting = (name: string): string | undefined => {
        const value = process.env[name]?.trim();
        return value === undefined || value === '' ? undefined : value;
    };
    const keySource = setting('LINKGATE_AGENT_KEY');
    let identity: { signer: AgentSigner; badge: string } | undefined;
    if (keySource !== undefined) {
        const chain = setting('LINKGATE_CHAIN');
        const badge = setting('LINKGATE_BADGE');
        if (chain === undefined || badge === undefined) throw new UsageError('LINKGATE_AGENT_KEY is set, so LINKGATE_CHAIN and LINKGATE_BADGE are needed too');
        identity = { signer: signingKey(chain, (await agentKey(chain, keySource)).signer), badge };
    }
    const allowedHosts = (process.env['LINKGATE_ALLOWED_HOSTS'] ?? '')
        .split(',')
        .map((host) => host.trim().toLowerCase())
        .filter((host) => host !== '');
    const peerTokens = peerTokensFrom(process.env['LINKGATE_PEER_TOKENS']);
    // Both MCP eras on one pipe: a client that opens with `initialize` gets the 2025 handshake, a client on revision
    // 2026-07-28 or later is served statelessly (https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning).
    // The Agent ID tools are offered once a ledger is named. They build and read; none of them sends anything.
    const ledger = setting('LINKGATE_AGENT_ID_LEDGER');
    const agentIdKey = setting('LINKGATE_AGENT_ID_KEY');
    const agentId =
        ledger === undefined
            ? undefined
            : {
                  ledger,
                  chainId: Number(setting('LINKGATE_AGENT_ID_CHAIN') ?? 97),
                  ...(agentIdKey === undefined ? {} : { account: privateKeyToAccount(await readPrivateKey(agentIdKey)) }),
              };
    serveStdio(() => createAdaptor({ ...identity, allowedHosts, peerTokens, ...(agentId === undefined ? {} : { agentId }) }), { onerror: (error) => console.error(`linkgate: ${error.message}`) });
    console.error(identity === undefined ? 'linkgate: serving over MCP with no key (public lane and peer tokens only)' : `linkgate: serving agent ${identity.signer.address} (${identity.signer.chain}) over MCP`);
}

async function runCallAgent(args: string[]): Promise<void> {
    const { values, set, rest } = flags(args, ['context', 'token', 'key', 'chain', 'badge'], ['json']);
    const [cardUrl, text] = rest;
    if (cardUrl === undefined || text === undefined || rest.length !== 2) throw new UsageError('call takes a card or site address and one message, in quotes');
    const options: CallOptions & { contextId?: string } = {};
    const keySource = values.get('key');
    if (keySource !== undefined) {
        const chain = required(values, 'chain');
        options.signer = signingKey(chain, (await agentKey(chain, keySource)).signer);
        options.badge = required(values, 'badge');
    }
    const tokenSource = values.get('token');
    if (tokenSource !== undefined) {
        const token = await readPeerToken(tokenSource);
        // The token goes only to the host that was named here, never to another host the card points at.
        const named = hostOf(cardUrl);
        options.peerTokenFor = (endpoint) => (endpoint.hostname === named ? token : undefined);
    }
    const context = values.get('context');
    if (context !== undefined) options.contextId = context;

    const reply = await callAgent(cardUrl, text, options);
    if (set.has('json')) {
        console.log(JSON.stringify(reply, null, 2));
        return;
    }
    const lane = reply.servedOn ?? reply.sentOn;
    console.log(`${reply.agent.name} answered on the ${lane} lane${reply.servedOn === null ? ' (as sent; the answer carries no receipt)' : ''}, over A2A ${reply.agent.version}`);
    if (reply.state !== 'completed') console.log(`state: ${reply.state}`);
    console.log(`\n${reply.text}\n`);
    if (reply.receipt !== null) console.log(`receipt ${reply.receipt.hash}${reply.receipt.verifyUrl === null ? '' : `  check it: ${reply.receipt.verifyUrl}`}`);
    if (reply.contextId !== null) console.log(`to continue: --context ${reply.contextId}`);
}

async function runSignBinding(args: string[]): Promise<void> {
    const { values } = flags(args, ['key', 'chain', 'owner']);
    const chain = required(values, 'chain');
    const { key } = await agentKey(chain, required(values, 'key'));
    console.log(bindingLine(await signBinding(key, chain, required(values, 'owner'))));
}

async function runKeygen(args: string[]): Promise<void> {
    const { values, rest } = flags(args, ['out']);
    if (rest.length !== 0) throw new UsageError('keygen takes no address; name the file with --out');
    const path = resolve(required(values, 'out'));
    const made = await generateAgentKey(path).catch((cause: unknown) => {
        if (cause instanceof Error && 'code' in cause && cause.code === 'EEXIST') throw new UsageError(`${path} already exists. A key is never written over`);
        throw cause;
    });
    console.log(`ed25519 public key  ${made.publicKeyHex}`);
    console.log(`address (base58)    ${made.address}`);
    console.log(`\nThe private key is in ${made.path}, readable by you only. Keep it there; it is not shown.`);
    console.log(`Give the agent a verified owner:\n  linkgate link --key file:${made.path} --chain <label> --name <name> --description <text> --card-url <https address> --owner-key-file <wallet export>`);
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

const WHAT_A_PROOF_CHECK_MEANS: Record<ProofCheckId, string> = {
    badge_named: 'the proof was made for this badge',
    request_anchored: 'the request is anchored on Concordium',
    proof_valid: 'the zero-knowledge proof verifies against the chain',
    credential_active: 'the identity credential is valid today',
    record_anchored: 'the record is the one anchored on Concordium, unchanged',
    owner_credential: "the proof comes from the badge owner's account",
    facts_proved: 'the statements carry the facts listed',
};

// Matches an address that starts with "http://" or "https://": the proof is fetched. Anything else is a file.
const WEB_ADDRESS = /^https?:\/\//;

async function runVerifyProof(args: string[]): Promise<void> {
    const { values, set, rest } = flags(args, ['node'], ['json']);
    const [source] = rest;
    if (source === undefined || rest.length !== 1) throw new UsageError('verify-proof takes the address or the file of one owner proof');
    let text: string;
    if (WEB_ADDRESS.test(source)) {
        const response = await fetch(source, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
        if (!response.ok) throw new Error(`${source} answered ${response.status}`);
        text = await response.text();
    } else {
        text = await readFile(resolve(source), 'utf8');
    }
    const check = await verifyOwnerProof(JSON.parse(text) as unknown, values.get('node') ?? TESTNET_NODE);
    if (set.has('json')) {
        console.log(JSON.stringify(check, null, 2));
    } else {
        const facts = check.proves.length === 0 ? 'nothing' : check.proves.join(', ');
        console.log(`${check.badge}: owner ${check.account} ${check.ok ? 'proved' : 'did NOT prove'} ${facts}${check.provedOn === undefined ? '' : `, on ${check.provedOn.slice(0, 10)}`}`);
        for (const line of check.lines) {
            console.log(`  ${line.ok ? 'yes' : 'NO '}  ${WHAT_A_PROOF_CHECK_MEANS[line.id]}${line.detail === undefined ? '' : ` (${line.detail})`}`);
        }
    }
    if (!check.ok) process.exitCode = 1;
}

/** True when the arguments name one address and no message: the older form of `call`, now `fetch`. */
function isOneAddress(args: string[]): boolean {
    let positionals = 0;
    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index] ?? '';
        if (arg === '--json') continue;
        if (arg.startsWith('--')) index += 1;
        else positionals += 1;
    }
    return positionals === 1;
}

const [command, ...args] = process.argv.slice(2);
try {
    if (command === '--help' || command === '-h' || command === 'help') console.log(USAGE);
    else if (command === '--version' || command === '-v') console.log(VERSION);
    // Before `fetch` had its name, `call` took one address and sent a signed request. Scripts written then still work.
    else if (command === 'call' && isOneAddress(args)) await runFetch(args);
    else if (command === 'call') await runCallAgent(args);
    else if (command === 'fetch') await runFetch(args);
    else if (command === 'keygen') await runKeygen(args);
    else if (command === 'sign-binding') await runSignBinding(args);
    else if (command === 'link') await runLink(args);
    else if (command === 'verify') await runVerify(args);
    else if (command === 'verify-proof') await runVerifyProof(args);
    else if (command === 'off') await runOff(args);
    else if (command === 'agent-id') await runAgentId(args, terminalIo());
    else if (command === 'mcp') await runMcp();
    else throw new UsageError(command === undefined ? '' : `unknown command ${command}`);
} catch (cause) {
    if (cause instanceof UsageError) {
        console.error(cause.message === '' ? USAGE : `${cause.message}\n\n${USAGE}`);
        process.exit(2);
    }
    // A link or a call that stopped says why in plain words. Anything else is shown as it is.
    if (cause instanceof CallError) console.error(`stopped (${cause.code}): ${cause.message}`);
    else console.error(cause instanceof LinkError ? `stopped: ${cause.message}` : cause instanceof Error ? cause.message : cause);
    process.exit(1);
}
