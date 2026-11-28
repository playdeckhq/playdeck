import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';

import { runAgentId, type AgentIdCommandIo } from '../src/agentid-cli';
import { registerAgentIdTools } from '../src/agentid-mcp';
import { AGENT, FakeLedger, HOLDER, LEDGER, STRANGER } from './agentid-ledger';

const KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

/** The command with a ledger in memory, a wallet tool that records what it was asked, and a person who answers `says`. */
function terminal(ledger: FakeLedger, says: string | null = 'yes') {
    const printed: string[] = [];
    const wallet: string[][] = [];
    const io: AgentIdCommandIo = {
        print: (line) => void printed.push(line),
        env: { AGENT_KEY: KEY, LINKGATE_AGENT_ID_LEDGER: LEDGER, LINKGATE_AGENT_ID_CHAIN: '56' },
        runWallet: async (args) => {
            wallet.push(args);
            return JSON.stringify({ success: true, data: args[1] === 'preview' ? { requestId: 'request-1', requireConfirmation: false } : { status: 'BROADCASTED', txHash: '0xabc' } });
        },
        ask: says === null ? null : async () => says,
        fetch: ledger.fetch,
    };
    const run = (...args: string[]) => runAgentId([...args, '--rpc', 'https://node.example'], io);
    return { run, printed, wallet, text: () => printed.join('\n') };
}

const BIND = ['bind', '--key', 'env:AGENT_KEY', '--owner', HOLDER];

describe('linkgate agent-id', () => {
    it('shows the bind and sends nothing unless told to', async () => {
        const { run, wallet, text } = terminal(new FakeLedger());
        await run(...BIND);
        expect(text()).toContain(`Stand behind the agent key ${AGENT.address.toLowerCase()} as its owner.`);
        expect(text()).toContain('Nothing was sent.');
        expect(text()).toContain(`baw contract-call preview --binanceChainId 56 --from ${HOLDER} --to ${LEDGER} --value 0 --inputData 0x`);
        expect(text()).not.toContain(KEY);
        expect(wallet).toEqual([]);
    });

    it('prints the call as JSON for another tool, again without sending', async () => {
        const { run, printed, wallet } = terminal(new FakeLedger());
        await run(...BIND, '--json');
        expect(JSON.parse(printed.join(''))).toMatchObject({ kind: 'bind', chainId: 56, from: HOLDER, to: LEDGER, value: '0', simulated: { ok: true } });
        expect(wallet).toEqual([]);
    });

    it('with --send has the wallet preview the call, asks, and sends after a typed yes', async () => {
        const { run, wallet, text } = terminal(new FakeLedger(), ' Yes ');
        await run(...BIND, '--send');
        expect(wallet.map((args) => args.slice(0, 2))).toEqual([['contract-call', 'preview'], ['contract-call', 'execute']]);
        expect(wallet[1]).toEqual(['contract-call', 'execute', '--requestId', 'request-1', '--json']);
        expect(text()).toContain('Sent. Transaction 0xabc');
    });

    it('sends nothing on any answer but yes', async () => {
        for (const answer of ['', 'y', 'no', 'yes please']) {
            const { run, wallet, text } = terminal(new FakeLedger(), answer);
            await run(...BIND, '--send');
            expect(wallet.map((args) => args[1])).toEqual(['preview']);
            expect(text()).toContain('Stopped. Nothing was sent.');
        }
    });

    it('does not send with nobody at a terminal, and does not ask the wallet about a call that would fail', async () => {
        const unattended = terminal(new FakeLedger(), null);
        await expect(unattended.run(...BIND, '--send')).rejects.toThrow('needs a person at a terminal');
        expect(unattended.wallet).toEqual([]);

        const failing = terminal(new FakeLedger());
        await expect(failing.run('bind', '--key', 'env:AGENT_KEY', '--owner', STRANGER, '--send')).rejects.toThrow('does not hold an Agent ID');
        expect(failing.wallet).toEqual([]);
    });

    it('makes a key, reads a status and builds a release', async () => {
        const ledger = new FakeLedger();
        const made = terminal(ledger);
        const path = join(await mkdtemp(join(tmpdir(), 'linkgate-agentid-cli-')), 'agent.key');
        await runAgentId(['keygen', '--out', path], { print: (line) => void made.printed.push(line), env: {}, runWallet: async () => '', ask: null });
        expect(made.text()).toMatch(/agent key address {2}0x[0-9a-fA-F]{40}/);
        await expect(runAgentId(['keygen', '--out', path], { print: () => undefined, env: {}, runWallet: async () => '', ask: null })).rejects.toThrow('never written over');

        const before = terminal(ledger);
        await before.run('status', AGENT.address);
        expect(before.text()).toContain('Nobody stands behind');
        ledger.owners.set(AGENT.address.toLowerCase(), HOLDER);
        const after = terminal(ledger);
        await after.run('status', AGENT.address);
        expect(after.text()).toContain(`${HOLDER} stands behind ${AGENT.address.toLowerCase()} and holds an Agent ID.`);

        const release = terminal(ledger);
        await release.run('release', AGENT.address, '--owner', HOLDER);
        expect(release.text()).toContain('Stop standing behind the agent key');
        expect(release.wallet).toEqual([]);
        await expect(terminal(ledger).run('send')).rejects.toThrow('agent-id takes keygen, bind, status, release or fetch');
    });

    it('sends a request signed with the key and no badge', async () => {
        const arrived: Request[] = [];
        const printed: string[] = [];
        await runAgentId(['fetch', 'https://api.example.com/v1/report', '--key', 'env:AGENT_KEY', '--data', '{}'], {
            print: (line) => void printed.push(line),
            env: { AGENT_KEY: KEY },
            runWallet: async () => '',
            ask: null,
            send: async (input) => (arrived.push(input as Request), new Response('served')),
        });
        expect(arrived[0]?.headers.get('signature-input')).toContain(AGENT.address.toLowerCase());
        expect(arrived[0]?.headers.has('Agent-Badge')).toBe(false);
        expect(printed).toEqual([`signed as ${AGENT.address.toLowerCase()}  200`, 'served']);
    });
});

describe('the Agent ID tools of the adaptor', () => {
    async function tools(ledger: FakeLedger, withKey = true) {
        const server = new McpServer({ name: 'test', version: '0' }, { capabilities: { tools: {} } });
        registerAgentIdTools(server, { ledger: LEDGER, chainId: 56, endpoints: ['https://node.example'], fetch: ledger.fetch, ...(withKey ? { account: AGENT } : {}) });
        const client = new Client({ name: 'test', version: '0' });
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
        await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
        return async (name: string, args: Record<string, unknown> = {}) => {
            const result = await client.callTool({ name, arguments: args });
            const [first] = result.content as { type: string; text: string }[];
            return { isError: result.isError === true, text: first?.text ?? '' };
        };
    }

    it('offers a status and two prepare tools, and none that sends', async () => {
        const call = await tools(new FakeLedger());
        const bind = await call('agent_id_prepare_bind', { owner: HOLDER });
        expect(bind.isError).toBe(false);
        expect(JSON.parse(bind.text)).toMatchObject({ wouldGoThrough: true, call: { kind: 'bind', from: HOLDER, to: LEDGER, value: '0' } });
        expect(bind.text).toContain('Nothing was sent.');
        expect(bind.text).not.toContain(KEY.slice(2));
        expect(JSON.parse((await call('agent_id_status')).text)).toMatchObject({ key: AGENT.address.toLowerCase(), verified: false });
        expect(JSON.parse((await call('agent_id_prepare_release', { owner: HOLDER })).text)).toMatchObject({ wouldGoThrough: false });
    });

    it('says so when the agent has no key, or the chain cannot be read', async () => {
        expect(await (await tools(new FakeLedger(), false))('agent_id_prepare_bind', { owner: HOLDER })).toMatchObject({ isError: true });
        const ledger = new FakeLedger();
        ledger.down = true;
        const down = await (await tools(ledger))('agent_id_status');
        expect(down).toMatchObject({ isError: true });
        expect(down.text).toContain('BNB Chain could not be read');
    });
});
