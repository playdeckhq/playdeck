import { decodeFunctionData, encodeErrorResult, encodeFunctionResult, recoverTypedDataAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { AGENT_ID_CONTRACT, LEDGER_ABI } from '../src/agentid';

// The first two accounts of the standard development mnemonic. Public keys that hold nothing.
export const AGENT = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
export const OTHER = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
export const LEDGER = '0x00000000000000000000000000000000000000aa';
export const STAND_IN = '0x00000000000000000000000000000000000000bb';
export const HOLDER = '0x1111111111111111111111111111111111111111';
export const STRANGER = '0x2222222222222222222222222222222222222222';
const NOBODY = `0x${'0'.repeat(40)}` as Hex;
export const NOW_MS = Date.UTC(2026, 10, 22);
const same = (one: string, other: string): boolean => one.toLowerCase() === other.toLowerCase();

/** The ledger held in memory, answering JSON-RPC the way a node does: it checks a bind as the contract would. */
export class FakeLedger {
    chainId = 56;
    credential: string = AGENT_ID_CONTRACT;
    holders = new Set<string>([HOLDER]);
    owners = new Map<string, string>();
    nonce = 0n;
    down = false;
    asked: string[] = [];

    private reverted(errorName: 'NoCredential' | 'KeyAlreadyBound' | 'BadKeyProof' | 'KeyNotBound' | 'NotKeyOrOwner', args: unknown[]): Response {
        const data = encodeErrorResult({ abi: LEDGER_ABI, errorName, args } as Parameters<typeof encodeErrorResult>[0]);
        return Response.json({ jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted', data } });
    }

    readonly fetch: typeof fetch = async (_endpoint, init) => {
        const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: [{ from?: string; to: string; data: Hex }?] };
        if (this.down) return new Response('busy', { status: 503 });
        const result = (value: string): Response => Response.json({ jsonrpc: '2.0', id: 1, result: value });
        if (method === 'eth_chainId') return result(`0x${this.chainId.toString(16)}`);
        const call = params[0];
        if (method !== 'eth_call' || call === undefined || !same(call.to, LEDGER)) return result('0x');
        const decoded = decodeFunctionData({ abi: LEDGER_ABI, data: call.data });
        this.asked.push(decoded.functionName);
        const from = call.from ?? NOBODY;
        switch (decoded.functionName) {
            case 'CREDENTIAL':
                return result(encodeFunctionResult({ abi: LEDGER_ABI, functionName: 'CREDENTIAL', result: this.credential as Hex }));
            case 'nonces':
                return result(encodeFunctionResult({ abi: LEDGER_ABI, functionName: 'nonces', result: this.nonce }));
            case 'ownerOf':
                return result(encodeFunctionResult({ abi: LEDGER_ABI, functionName: 'ownerOf', result: (this.owners.get(decoded.args[0].toLowerCase()) ?? NOBODY) as Hex }));
            case 'isVerified': {
                const owner = this.owners.get(decoded.args[0].toLowerCase());
                return result(encodeFunctionResult({ abi: LEDGER_ABI, functionName: 'isVerified', result: [owner !== undefined && this.holders.has(owner), (owner ?? NOBODY) as Hex] }));
            }
            case 'bind': {
                const [key, deadline, signature] = decoded.args;
                if (!this.holders.has(from.toLowerCase())) return this.reverted('NoCredential', [from]);
                const signer = await recoverTypedDataAddress({
                    domain: { name: 'PlaydeckLedger', version: '1', chainId: this.chainId, verifyingContract: LEDGER },
                    types: { Bind: [{ name: 'owner', type: 'address' }, { name: 'key', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
                    primaryType: 'Bind',
                    message: { owner: from as Hex, key, nonce: this.nonce, deadline },
                    signature,
                });
                return same(signer, key) ? result('0x') : this.reverted('BadKeyProof', []);
            }
            case 'release': {
                const owner = this.owners.get(decoded.args[0].toLowerCase());
                if (owner === undefined) return this.reverted('KeyNotBound', [decoded.args[0]]);
                return same(owner, from) || same(decoded.args[0], from) ? result('0x') : this.reverted('NotKeyOrOwner', [from]);
            }
        }
    };
}

export const on = (ledger: FakeLedger, chainId = 56) => ({ ledger: LEDGER, chainId, endpoints: ['https://node.example'], fetch: ledger.fetch });
