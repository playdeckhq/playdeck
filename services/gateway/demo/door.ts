// Three callers at one persona's door, whose owner set: "only agents whose owner proved they are 18 or older".
//
//   tsx demo/door.ts
//
// Runs the real gateway and the real gate in this process. The chain and the persona API are stand-ins held in
// memory, so nothing leaves the machine: the registry knows one agent, and the check of an owner's proof answers
// as Concordium did for the round recorded on testnet (packages/agent/test/fixtures).
import { pathToFileURL } from 'node:url';

import { ETH_BADGE, ethCall, FakeRegistry, NOW } from '@linkgate/gate/testing';
import type { GateReceipt } from '@linkgate/gate/web';

import type { OwnerProofCheck } from '../../../packages/agent/src/ownerproof';
import { testnetRecord } from '../../../packages/agent/test/ownerproof-node';
import { createGateway } from '../src/app';
import { personaDoors } from '../src/door';
import { ownerFactsFinder } from '../src/ownerfacts';

const USER = '3c000ac7-9ca4-493c-8d8e-89cdc5d45b60';
const A2A = `https://agents.example.com/api/persona/${USER}/a2a/v1`;
const GATE_KEY = 'demo-gate-key';
const RPC = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'hi' }] } } });
const THREE_DAYS_MS = 3 * 86_400_000;

export interface DoorDemoAnswer {
    caller: string;
    status: number;
    body: Record<string, unknown>;
    /** What the gate told the persona API about the caller, when it was let in. */
    told: Record<string, string> | null;
    receipt: GateReceipt | undefined;
}

export async function doorDemo(rule: Record<string, unknown> = { level: 'facts', facts: ['adult'], max_proof_age_days: 90 }): Promise<DoorDemoAnswer[]> {
    const record = testnetRecord();
    const written: GateReceipt[] = [];
    const reached: Headers[] = [];
    // The persona API: it answers the gate's question about the door, and takes the calls that get through.
    const api: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/door/reach')) return Response.json(rule);
        if (url.pathname.endsWith('/price')) return Response.json({ micro_ccd: null });
        reached.push(new Headers(init?.headers));
        return Response.json({ jsonrpc: '2.0', id: 1, result: 'from the persona' });
    };
    const verify = async (): Promise<OwnerProofCheck> => ({
        ok: true,
        badge: ETH_BADGE,
        account: record.account,
        proves: ['adult', 'eu-nationality'],
        provedOn: new Date(NOW() - THREE_DAYS_MS).toISOString(),
        lines: [],
        checkedAt: new Date(NOW()).toISOString(),
    });
    const app = createGateway({
        upstream: 'http://persona.internal:8000',
        gateKey: GATE_KEY,
        fetch: api,
        open: { peers: true, publicPerMinute: 10 },
        gate: {
            network: 'testnet',
            reader: new FakeRegistry(),
            now: NOW,
            receipts: { write: async (receipt) => void written.push(receipt) },
            door: personaDoors({ upstream: 'http://persona.internal:8000', gateKey: GATE_KEY, fetch: api, now: NOW }),
            ownerFacts: ownerFactsFinder({ verify, fetchJson: async () => null, pin: async () => null, now: NOW }),
        },
    });

    const signed = await ethCall({ url: A2A, body: RPC });
    // Signed again: a signature carries a nonce, and the gate takes each nonce once.
    const withProof = new Headers((await ethCall({ url: A2A, body: RPC })).headers);
    withProof.set('concordium-buyer-proof', Buffer.from(JSON.stringify(record)).toString('base64url'));
    const callers: [string, Request][] = [
        ['no badge', new Request(A2A, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: RPC })],
        ['a badge, and an owner who proved nothing', signed],
        ['a badge, and an owner who proved they are 18 or older', new Request(A2A, { method: 'POST', headers: withProof, body: RPC })],
    ];

    const answers: DoorDemoAnswer[] = [];
    for (const [caller, request] of callers) {
        const before = reached.length;
        const response = await app.request(request);
        const passedOn = reached[before];
        answers.push({
            caller,
            status: response.status,
            body: (await response.json()) as Record<string, unknown>,
            told: passedOn === undefined ? null : Object.fromEntries([...passedOn].filter(([name]) => name.startsWith('x-verified-') || name === 'x-caller-lane')),
            receipt: written.at(-1),
        });
    }
    return answers;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
    for (const answer of await doorDemo()) {
        console.log(`\n${answer.caller}\n  answer ${answer.status}: ${JSON.stringify(answer.body)}`);
        if (answer.told !== null) console.log(`  the persona is told: ${JSON.stringify(answer.told)}`);
        console.log(`  receipt: allowed ${String(answer.receipt?.allowed)}, error ${String(answer.receipt?.error)}, door ${JSON.stringify(answer.receipt?.door)}`);
    }
}
