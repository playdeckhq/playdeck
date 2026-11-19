// The gate, seen from the caller's side. Four calls to one persona's agent endpoint, through the gateway:
//
//   1. unsigned                                   refused, and told what to bring
//   2. signed, naming a badge that does not exist refused
//   3. signed by a key that is not the agent's    refused
//   4. signed by the demo persona, agent 1258     reaches the persona
//
// Agent 1258 is registered on Concordium testnet and its key is bound to an owner there. That, and nothing
// in this script, is why the fourth call gets through.
//
//   pnpm --filter @playdeck/gateway demo <user id of the persona to call> [gateway address]
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BADGE_HEADER, signEthereumRequest } from '@linkgate/core';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const BASE_SEPOLIA = 84532;
// Looks like a badge, and belongs to nobody.
const UNKNOWN_BADGE = 'JyP9Y1111111111111111';

const [userId, gateway = 'http://127.0.0.1:8010'] = process.argv.slice(2);
if (userId === undefined) {
    console.error('usage: pnpm --filter @playdeck/gateway demo <user id> [gateway address]');
    process.exit(2);
}

const secrets = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'infra', 'local', 'secrets');
const persona = JSON.parse(readFileSync(join(secrets, 'testnet-persona.json'), 'utf8')) as { privateKey: `0x${string}` };
const agent = JSON.parse(readFileSync(join(secrets, 'testnet-agent.json'), 'utf8')) as { badge: string; tokenId: string };

const url = `${gateway}/api/persona/${userId}/a2a/v1`;
// A question any agent may ask: the state of a task. The task does not exist, so a persona that is reached
// answers "not found". That answer is the proof the call got past the gate.
const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tasks/get', params: { id: '00000000-0000-4000-8000-000000000000' } });

function request(badge: string | null): Request {
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (badge !== null) headers.set(BADGE_HEADER, badge);
    return new Request(url, { method: 'POST', headers, body });
}

async function show(label: string, call: Request): Promise<void> {
    const response = await fetch(call);
    const text = await response.text();
    let said: string;
    try {
        const parsed = JSON.parse(text) as { error?: unknown; result?: unknown };
        said = JSON.stringify(parsed.error ?? parsed.result ?? parsed);
    } catch {
        said = text.slice(0, 120);
    }
    const verdict = response.status === 200 ? 'reached the persona' : 'stopped at the gate';
    console.log(`${label}\n   ${response.status}  ${verdict}  ${said.slice(0, 160)}`);
}

const own = privateKeyToAccount(persona.privateKey);
const stranger = privateKeyToAccount(generatePrivateKey());

console.log(`calling ${url}\n`);
await show('1. no signature', request(null));
await show('2. signed, with a badge nobody holds', await signEthereumRequest(request(UNKNOWN_BADGE), own, BASE_SEPOLIA));
await show(`3. signed by a stranger's key, claiming to be agent ${agent.tokenId}`, await signEthereumRequest(request(agent.badge), stranger, BASE_SEPOLIA));
await show(`4. signed by agent ${agent.tokenId}'s own key`, await signEthereumRequest(request(agent.badge), own, BASE_SEPOLIA));
