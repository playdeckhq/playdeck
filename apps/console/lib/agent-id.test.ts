// Run with: npx tsx --test lib/agent-id.test.ts (the site has no test runner of its own).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AGENT_ID_LEDGER, addressOnExplorer, readLedger, shortAddress, type AgentIdLedger } from './agent-id';

const LEDGER: AgentIdLedger = { address: `0x${'c'.repeat(40)}`, chainId: 97, credential: `0x${'d'.repeat(40)}` };
const word = (hex: string): string => `0x${hex.padStart(64, '0')}`;

/** A public endpoint held in memory. */
function endpoint(options: { chainId?: number; owners?: string; credential?: string; noCounter?: boolean } = {}) {
    const asked: string[] = [];
    const send: typeof fetch = async (_url, init) => {
        const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: [{ data?: string }?] };
        const data = params[0]?.data;
        asked.push(data === undefined ? method : `${method} ${data}`);
        const result = (value: unknown): Response => Response.json({ jsonrpc: '2.0', id: 1, result: value });
        if (method === 'eth_chainId') return result(`0x${(options.chainId ?? 97).toString(16)}`);
        if (data === '0x72e5a201') return result(options.credential ?? word('d'.repeat(40)));
        if (options.noCounter === true) return Response.json({ jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted' } });
        return result(options.owners ?? word('3'));
    };
    return { send, asked };
}

test('no ledger is named today, so the page has nothing to show or read', () => {
    assert.equal(AGENT_ID_LEDGER, undefined);
});

test('an address links to the explorer of its own chain, and nothing else gets a link', () => {
    assert.equal(addressOnExplorer(97, `0x${'C'.repeat(40)}`), `https://testnet.bscscan.com/address/0x${'c'.repeat(40)}`);
    assert.equal(addressOnExplorer(56, `0x${'c'.repeat(40)}`), `https://bscscan.com/address/0x${'c'.repeat(40)}`);
    assert.equal(addressOnExplorer(97, '../x?y'), null);
    assert.equal(shortAddress(`0x${'c'.repeat(40)}`), '0xcccc…cccc');
});

test("the count is the ledger's own counter, read with one call", async () => {
    const chain = endpoint();
    assert.deepEqual(await readLedger(LEDGER, chain.send), { read: true, owners: 3, credentialMatches: true });
    assert.deepEqual(chain.asked, ['eth_chainId', 'eth_call 0x72e5a201', 'eth_call 0x0db02622']);
    assert.deepEqual(await readLedger(LEDGER, endpoint({ owners: word('0') }).send), { read: true, owners: 0, credentialMatches: true });
});

test('a ledger that asks for another credential is said to', async () => {
    const reading = await readLedger(LEDGER, endpoint({ credential: word('e'.repeat(40)) }).send);
    assert.deepEqual(reading, { read: true, owners: 3, credentialMatches: false });
});

test('what cannot be read is said plainly, never shown as a number', async () => {
    assert.deepEqual(await readLedger(LEDGER, endpoint({ chainId: 56 }).send), { read: false, why: 'unreachable' });
    assert.deepEqual(await readLedger(LEDGER, endpoint({ credential: '0x' }).send), { read: false, why: 'no-ledger' });
    assert.deepEqual(await readLedger(LEDGER, endpoint({ owners: '0x' }).send), { read: false, why: 'no-ledger' });
    assert.deepEqual(await readLedger(LEDGER, endpoint({ noCounter: true }).send), { read: false, why: 'unreachable' });
    assert.deepEqual(await readLedger(LEDGER, endpoint({ owners: `0x${'f'.repeat(64)}` }).send), { read: false, why: 'unreachable' });
    const down: typeof fetch = async () => {
        throw new TypeError('network');
    };
    assert.deepEqual(await readLedger(LEDGER, down), { read: false, why: 'unreachable' });
});
