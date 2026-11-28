import { mkdtemp, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BADGE_HEADER } from '@linkgate/core';
import { decodeFunctionData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import {
    AgentIdError,
    createKeyFetch,
    generateEvmAgentKey,
    keyStatus,
    LEDGER_ABI,
    prepareBind,
    prepareRelease,
    previewOf,
    walletExecute,
    walletPreview,
    type LedgerCall,
} from '../src/agentid';
import { readPrivateKey } from '../src/keysource';
import { evmSigner } from '../src/signer';
import { AGENT, FakeLedger, HOLDER, LEDGER, NOW_MS, on, OTHER, STAND_IN, STRANGER } from './agentid-ledger';

const bind = (ledger: FakeLedger, owner = HOLDER) => prepareBind({ ...on(ledger), account: AGENT, owner, now: () => NOW_MS });

describe('the bind request', () => {
    it('is one call to the ledger from the holder, signed by the agent key for that holder only, and moves nothing', async () => {
        const ledger = new FakeLedger();
        ledger.nonce = 3n;
        const call = await bind(ledger);

        expect(call).toMatchObject({ kind: 'bind', chainId: 56, from: HOLDER, to: LEDGER, value: '0', key: AGENT.address.toLowerCase(), credential: 'agent-id', simulated: { ok: true } });
        expect(call.deadline).toBe(String(NOW_MS / 1000 + 7 * 86_400));
        const decoded = decodeFunctionData({ abi: LEDGER_ABI, data: call.data });
        expect(decoded.functionName).toBe('bind');
        expect(decoded.args?.slice(0, 2)).toEqual([AGENT.address, BigInt(NOW_MS / 1000 + 7 * 86_400)]);
        // The fake ledger recovers the signer as the contract does, with the nonce it holds: the call went through.
        expect(ledger.asked).toEqual(['CREDENTIAL', 'ownerOf', 'nonces', 'bind']);
    });

    it('is of no use to anyone but the holder it names', async () => {
        const ledger = new FakeLedger();
        ledger.holders.add(STRANGER);
        const call = await bind(ledger);
        const taken = await ledger.fetch('https://node.example', { method: 'POST', body: JSON.stringify({ method: 'eth_call', params: [{ from: STRANGER, to: LEDGER, data: call.data }] }) });
        expect(await taken.json()).toMatchObject({ error: { message: 'execution reverted' } });
    });

    it('says before anything is sent that the holder has no Agent ID', async () => {
        const call = await bind(new FakeLedger(), STRANGER);
        expect(call.simulated).toEqual({ ok: false, reason: `${STRANGER} does not hold an Agent ID` });
        expect(previewOf(call)).toContain('it would fail');
    });

    it('never calls a stand-in Agent ID', async () => {
        const ledger = new FakeLedger();
        ledger.chainId = 97;
        ledger.credential = STAND_IN;
        const refused = await prepareBind({ ...on(ledger, 97), account: AGENT, owner: STRANGER, now: () => NOW_MS });
        expect(refused).toMatchObject({ credential: 'test-stand-in', simulated: { ok: false, reason: `${STRANGER} does not hold the test stand-in for Agent ID` } });
        expect(previewOf(refused)).toContain('a stand-in for Agent ID, not Agent ID itself');
    });

    it('stops when the key is bound already, when the ledger is not the Agent ID ledger, and when the node is elsewhere', async () => {
        const bound = new FakeLedger();
        bound.owners.set(AGENT.address.toLowerCase(), HOLDER);
        await expect(bind(bound)).rejects.toThrow('already bound to that holder');
        bound.owners.set(AGENT.address.toLowerCase(), STRANGER);
        await expect(bind(bound)).rejects.toThrow(`already bound to ${STRANGER}`);

        const other = new FakeLedger();
        other.credential = STAND_IN;
        await expect(bind(other)).rejects.toThrow('does not ask for Agent ID');

        const elsewhere = new FakeLedger();
        elsewhere.chainId = 97;
        await expect(bind(elsewhere)).rejects.toThrow('the endpoint is on chain 97, not 56');

        const down = new FakeLedger();
        down.down = true;
        await expect(bind(down)).rejects.toThrow('BNB Chain could not be read');
        await expect(bind(new FakeLedger(), AGENT.address)).rejects.toThrow('a key of its own');
        await expect(prepareBind({ ledger: LEDGER, chainId: 1, account: AGENT, owner: HOLDER })).rejects.toBeInstanceOf(AgentIdError);
    });
});

describe('status and release', () => {
    it('reads who stands behind a key', async () => {
        const ledger = new FakeLedger();
        expect(await keyStatus(AGENT.address, on(ledger))).toEqual({ key: AGENT.address.toLowerCase(), verified: false, owner: null, chainId: 56, ledger: LEDGER, credential: 'agent-id' });
        ledger.owners.set(AGENT.address.toLowerCase(), HOLDER);
        expect(await keyStatus(AGENT.address, on(ledger))).toMatchObject({ verified: true, owner: HOLDER });
        // An owner who no longer holds the credential still shows as the owner, and the key is not verified.
        ledger.holders.clear();
        expect(await keyStatus(AGENT.address, on(ledger))).toMatchObject({ verified: false, owner: HOLDER });
    });

    it('builds a release only the owner or the key can send', async () => {
        const ledger = new FakeLedger();
        expect((await prepareRelease(AGENT.address, HOLDER, on(ledger))).simulated).toEqual({ ok: false, reason: 'the key is not bound to anyone' });
        ledger.owners.set(AGENT.address.toLowerCase(), HOLDER);
        const call = await prepareRelease(AGENT.address, HOLDER, on(ledger));
        expect(call).toMatchObject({ kind: 'release', from: HOLDER, to: LEDGER, value: '0', simulated: { ok: true } });
        expect(decodeFunctionData({ abi: LEDGER_ABI, data: call.data })).toMatchObject({ functionName: 'release', args: [AGENT.address] });
        expect((await prepareRelease(AGENT.address, STRANGER, on(ledger))).simulated).toEqual({ ok: false, reason: `${STRANGER} is neither the key nor its owner` });
    });
});

describe('what the holder is shown', () => {
    it('names the chain, the contract, the function, the sender and that nothing is moved or approved', async () => {
        const text = previewOf(await bind(new FakeLedger()));
        expect(text).toContain(`Stand behind the agent key ${AGENT.address.toLowerCase()} as its owner.`);
        expect(text).toContain('chain      BNB Chain (56)');
        expect(text).toContain(`contract   ${LEDGER}`);
        expect(text).toContain('function   bind(key, deadline, signature)');
        expect(text).toContain(`sent from  ${HOLDER}`);
        expect(text).toContain('value      0. No token approval is asked for.');
        expect(text).toContain('good until 2026-11-29T00:00:00.000Z');
        expect(text).toContain('it goes through');
    });
});

describe("the holder's wallet", () => {
    const call = async (): Promise<LedgerCall> => bind(new FakeLedger());

    it('previews the exact call, with no value, and sends only the request it previewed', async () => {
        const ran: string[][] = [];
        const run = async (args: string[]): Promise<string> => {
            ran.push(args);
            return args[1] === 'preview'
                ? JSON.stringify({ success: true, data: { requestId: 'request-1', requireConfirmation: true, simulationResult: { simulationCode: '000000000' } } })
                : JSON.stringify({ success: true, data: { orderId: 'order-1', status: 'PENDING_CONFIRMATION', txHash: null, message: 'Please confirm in the app' } });
        };
        const built = await call();
        const preview = await walletPreview(built, run);
        expect(preview).toMatchObject({ requestId: 'request-1', requireConfirmation: true });
        expect(ran).toEqual([['contract-call', 'preview', '--binanceChainId', '56', '--from', HOLDER, '--to', LEDGER, '--value', '0', '--inputData', built.data, '--json']]);

        expect(await walletExecute(preview, run)).toEqual({ status: 'PENDING_CONFIRMATION', transaction: null, message: 'Please confirm in the app' });
        expect(ran[1]).toEqual(['contract-call', 'execute', '--requestId', 'request-1', '--json']);
    });

    it('stops at a preview the wallet refused or gave no request for', async () => {
        const built = await call();
        await expect(walletPreview(built, async () => JSON.stringify({ success: false, error: { code: 351805, message: 'simulation failed' } }))).rejects.toThrow('the wallet refused the preview');
        await expect(walletPreview(built, async () => JSON.stringify({ success: true, data: { intercepted: true } }))).rejects.toThrow('no request id');
        await expect(walletPreview(built, async () => 'not json')).rejects.toThrow('did not answer in JSON');
    });

    it('is not used on the test network', async () => {
        const ledger = new FakeLedger();
        ledger.chainId = 97;
        ledger.credential = STAND_IN;
        ledger.holders.add(HOLDER);
        const built = await prepareBind({ ...on(ledger, 97), account: AGENT, owner: HOLDER });
        let ran = false;
        await expect(walletPreview(built, async () => ((ran = true), '{}'))).rejects.toThrow('works on BNB Chain (56)');
        expect(ran).toBe(false);
    });
});

describe('the agent key', () => {
    it('is made on this machine, readable by its owner only, and never written over', async () => {
        const path = join(await mkdtemp(join(tmpdir(), 'linkgate-agentid-')), 'agent.key');
        const made = await generateEvmAgentKey(path);
        expect((await stat(path)).mode & 0o777).toBe(0o600);
        expect(privateKeyToAccount(await readPrivateKey(`file:${path}`)).address).toBe(made.address);
        await expect(generateEvmAgentKey(path)).rejects.toMatchObject({ code: 'EEXIST' });
    });

    it('signs requests with no badge, which is how a gate knows to read the ledger', async () => {
        const sent: Request[] = [];
        const keyFetch = createKeyFetch({ signer: evmSigner(OTHER, 56), fetch: async (input) => (sent.push(input as Request), new Response('ok')) });
        await keyFetch('https://api.example.com/v1/report', { method: 'POST', body: '{}' });
        expect(sent[0]?.headers.get('signature-input')).toContain(OTHER.address.toLowerCase());
        expect(sent[0]?.headers.has(BADGE_HEADER)).toBe(false);
    });
});
