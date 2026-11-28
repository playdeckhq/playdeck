import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { keyStatus, prepareBind, prepareRelease, type LedgerCall } from '../../../packages/agent/src/agentid';
import { ledgerReader } from '../src/agentid';

// The whole lane against the real contracts on a local chain: the bind request `linkgate` builds is accepted by
// PlaydeckLedger as compiled, and the gateway's reader then names the holder. It runs only when a local anvil
// with the contracts on it is named (see the note in the hackathon log for the commands); nothing here can
// reach a public network, because the reader and the request builder refuse any endpoint that is not chain 97
// and the accounts are anvil's own unlocked ones.
const rpc = process.env.AGENT_ID_ANVIL_RPC;
const ledger = process.env.AGENT_ID_ANVIL_LEDGER ?? '';
const credential = process.env.AGENT_ID_ANVIL_CREDENTIAL ?? '';
const holder = (process.env.AGENT_ID_ANVIL_HOLDER ?? '').toLowerCase();
const stranger = (process.env.AGENT_ID_ANVIL_STRANGER ?? '').toLowerCase();

async function ask(method: string, params: unknown[]): Promise<unknown> {
    const response = await fetch(rpc ?? '', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const said = (await response.json()) as { result?: unknown; error?: { message?: string } };
    if (said.error !== undefined) throw new Error(said.error.message ?? 'refused');
    return said.result;
}

/** Sends a prepared call from one of anvil's unlocked accounts, as the holder's wallet would, and says whether it held. */
async function send(call: LedgerCall): Promise<boolean> {
    const hash = await ask('eth_sendTransaction', [{ from: call.from, to: call.to, data: call.data, value: '0x0' }]);
    const receipt = (await ask('eth_getTransactionReceipt', [hash])) as { status?: string } | null;
    return receipt?.status === '0x1';
}

describe.skipIf(rpc === undefined)('the Agent ID lane on a local chain with the real ledger', () => {
    const on = { ledger, chainId: 97, endpoints: [rpc ?? ''] };
    const reader = () => ledgerReader({ chainId: 97, ledger, credential, endpoints: [rpc ?? ''] });

    it('binds a new key to its holder, lets the gateway read it, and releases it', async () => {
        const account = privateKeyToAccount(generatePrivateKey());
        const key = account.address.toLowerCase();
        expect(await reader()(key)).toBeNull();

        const refused = await prepareBind({ ...on, account, owner: stranger });
        expect(refused.simulated).toEqual({ ok: false, reason: `${stranger} does not hold the test stand-in for Agent ID` });

        const bind = await prepareBind({ ...on, account, owner: holder });
        expect(bind.simulated).toEqual({ ok: true });
        expect(await send(bind)).toBe(true);

        expect(await keyStatus(key, on)).toMatchObject({ verified: true, owner: holder, credential: 'test-stand-in' });
        expect(await reader()(key)).toEqual({ owner: holder, key, chain: 'eip155:97', ledger: ledger.toLowerCase(), credential: 'test-stand-in' });
        // The same signed request cannot be used a second time.
        await expect(ask('eth_call', [{ from: holder, to: bind.to, data: bind.data }, 'latest'])).rejects.toThrow();

        const release = await prepareRelease(key, holder, on);
        expect(release.simulated).toEqual({ ok: true });
        expect(await send(release)).toBe(true);
        expect(await reader()(key)).toBeNull();
        expect(await keyStatus(key, on)).toMatchObject({ verified: false, owner: null });
    });
});
