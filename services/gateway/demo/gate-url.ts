// Demo scene 6: an agent that refuses all strangers gets a gate URL. Runs on this machine only: the agent behind
// the gate is a local https stub, and the Concordium registry is the test registry held in memory.
//
//   pnpm --filter @playdeck/gateway exec tsx demo/gate-url.ts

import { ethCall, FakeRegistry, NOW } from '@linkgate/gate/testing';
import { Hono } from 'hono';

import { GATE_SECRET_HEADER, mountGateUrls } from '../src/gateurl';
import { sendToTarget, type TargetLimits } from '../src/target';
import { startTarget, testCertificate } from '../test/fixtures/tls-target';

const SLUG = 'hermesdemo1';
const SECRET = 'pd_gate_demo_secret';
const GATE = `https://gate.playdeck.co/g/${SLUG}`;
const RPC = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'What is on today?' }] } } });

const tls = testCertificate();
// The agent behind the gate answers only requests that carry the gate's secret.
const hermes = await startTarget(tls, (seen, response) => {
    if (seen.headers[GATE_SECRET_HEADER.toLowerCase()] !== SECRET) {
        response.writeHead(403, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: 'strangers are not answered' }));
        return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { role: 'ROLE_AGENT', parts: [{ text: `Hermes here. You came through the gate as badge ${String(seen.headers['playdeck-gate-agent-badge'])}.` }] } }));
});

const local: TargetLimits = { resolve: async () => [{ address: '127.0.0.1', family: 4 }], ca: tls.cert, allowAddress: (address) => address === '127.0.0.1' };
const app = new Hono();
mountGateUrls(app, {
    upstream: 'http://api.internal',
    gateKey: 'demo-gate-key',
    gate: { network: 'testnet', reader: new FakeRegistry(), now: NOW, receipts: { write: async (receipt) => void console.log(`  receipt: ${receipt.allowed ? 'allowed' : `refused (${receipt.error ?? ''})`} ${receipt.method} ${receipt.path}`) } },
    asCalled: (c) => new URL(c.req.url),
    callerOf: () => 'demo',
    fetch: async () => Response.json({ id: 'demo', slug: SLUG, name: 'Hermes', kind: 'a2a', target_url: `${hermes.origin}/a2a`, card_url: null, access: 'verified', public_per_minute: 10, secret: SECRET }),
    target: local,
});

async function show(title: string, request: Request): Promise<void> {
    console.log(`\n${title}`);
    const response = await app.request(request);
    console.log(`  ${response.status}: ${await response.text()}`);
}

try {
    const direct = await sendToTarget({ url: new URL(`${hermes.origin}/a2a`), method: 'POST', headers: new Headers({ 'Content-Type': 'application/json' }), body: new TextEncoder().encode(RPC) }, local);
    console.log(`0. Hermes called directly, not through the gate\n  ${direct.status}: ${await direct.text()}`);

    await show('1. A caller with no badge', new Request(GATE, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: RPC }));
    await show('2. An agent with a verified owner on Concordium', await ethCall({ url: GATE, body: RPC }));
    const signed = await ethCall({ url: GATE, body: RPC, created: NOW() / 1000 + 1 });
    await show('3. The same agent, with the message changed after signing', new Request(GATE, { method: 'POST', headers: signed.headers, body: RPC.replace('today', 'your keys') }));
} finally {
    await hermes.close();
}
