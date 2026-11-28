import { describe, expect, it } from 'vitest';

import { AGENT_ID_CONTRACT, ledgerReader, type LedgerReaderOptions } from '../src/agentid';

const LEDGER = '0x00000000000000000000000000000000000000Aa';
const STAND_IN = '0x00000000000000000000000000000000000000Bb';
const KEY = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const HOLDER = '0x1111111111111111111111111111111111111111';
const NOBODY = `0x${'0'.repeat(40)}`;
const word = (hex: string): string => hex.replace('0x', '').toLowerCase().padStart(64, '0');

/** A BNB Chain endpoint held in memory: one ledger, with the bindings the test puts in it. */
class FakeChain {
    chainId = 56;
    credential = AGENT_ID_CONTRACT;
    bound = new Map<string, { owner: string; holds: boolean }>();
    down = false;
    garbled = false;
    calls: string[] = [];

    readonly fetch: typeof fetch = async (_endpoint, init) => {
        const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: [{ to: string; data: string }?] };
        this.calls.push(method === 'eth_call' ? `eth_call ${params[0]?.data.slice(0, 10)}` : method);
        if (this.down) return new Response('busy', { status: 503 });
        const result = (value: string): Response => Response.json({ jsonrpc: '2.0', id: 1, result: value });
        if (method === 'eth_chainId') return result(`0x${this.chainId.toString(16)}`);
        const call = params[0];
        if (method !== 'eth_call' || call === undefined || call.to.toLowerCase() !== LEDGER.toLowerCase()) return result('0x');
        if (call.data === '0x72e5a201') return result(`0x${word(this.credential)}`);
        if (this.garbled) return result('0x01');
        const binding = this.bound.get(`0x${call.data.slice(-40)}`);
        return result(`0x${word(binding?.holds === true ? '0x1' : '0x0')}${word(binding?.owner ?? NOBODY)}`);
    };
}

function reader(chain: FakeChain, clock: { at: number }, overrides: Partial<LedgerReaderOptions> = {}) {
    return ledgerReader({ chainId: 56, ledger: LEDGER, credential: AGENT_ID_CONTRACT, endpoints: ['https://one.example'], fetch: chain.fetch, now: () => clock.at, ...overrides });
}

const bind = (chain: FakeChain, holds = true): void => void chain.bound.set(KEY.toLowerCase(), { owner: HOLDER, holds });
const reads = (chain: FakeChain): number => chain.calls.filter((call) => call === 'eth_call 0xb9209e33').length;

describe('the ledger reader for the Agent ID lane', () => {
    it('names the holder behind a bound key, and says it rests on Agent ID only on BNB Chain itself', async () => {
        const chain = new FakeChain();
        bind(chain);
        expect(await reader(chain, { at: 0 })(KEY)).toEqual({ owner: HOLDER, key: KEY.toLowerCase(), chain: 'eip155:56', ledger: LEDGER.toLowerCase(), credential: 'agent-id' });

        const test = new FakeChain();
        test.chainId = 97;
        test.credential = STAND_IN;
        bind(test);
        expect(await reader(test, { at: 0 }, { chainId: 97, credential: STAND_IN })(KEY)).toMatchObject({ chain: 'eip155:97', credential: 'test-stand-in' });
    });

    it('answers nobody for a key that is not bound, or whose owner does not hold the credential', async () => {
        const chain = new FakeChain();
        expect(await reader(chain, { at: 0 })(KEY)).toBeNull();
        bind(chain, false);
        expect(await reader(chain, { at: 0 })(KEY)).toBeNull();
        expect(await reader(chain, { at: 0 })('not an address')).toBeNull();
    });

    it('remembers a binding for thirty seconds, so a release bites within that time', async () => {
        const chain = new FakeChain();
        const clock = { at: 0 };
        bind(chain);
        const lookup = reader(chain, clock);
        expect(await lookup(KEY)).not.toBeNull();
        chain.bound.clear();
        clock.at = 29_000;
        expect(await lookup(KEY.toLowerCase())).not.toBeNull();
        expect(reads(chain)).toBe(1);
        clock.at = 31_000;
        expect(await lookup(KEY)).toBeNull();
        expect(reads(chain)).toBe(2);
    });

    it('asks again after five seconds for a key nobody stood behind, so a new binding is seen soon', async () => {
        const chain = new FakeChain();
        const clock = { at: 0 };
        const lookup = reader(chain, clock);
        expect(await lookup(KEY)).toBeNull();
        bind(chain);
        clock.at = 4_000;
        expect(await lookup(KEY)).toBeNull();
        clock.at = 6_000;
        expect(await lookup(KEY)).toMatchObject({ owner: HOLDER });
    });

    it('throws when the chain cannot be read, and does not remember the failure', async () => {
        const chain = new FakeChain();
        bind(chain);
        const lookup = reader(chain, { at: 0 });
        chain.down = true;
        await expect(lookup(KEY)).rejects.toThrow('BNB Chain could not be read: the endpoint answered 503');
        chain.down = false;
        expect(await lookup(KEY)).toMatchObject({ owner: HOLDER });
    });

    it('goes on to the next endpoint when one fails', async () => {
        const chain = new FakeChain();
        bind(chain);
        const fetchBoth: typeof fetch = async (endpoint, init) => (String(endpoint).includes('one') ? new Response('busy', { status: 503 }) : chain.fetch(endpoint, init));
        const lookup = reader(chain, { at: 0 }, { endpoints: ['https://one.example', 'https://two.example'], fetch: fetchBoth });
        expect(await lookup(KEY)).toMatchObject({ owner: HOLDER });
    });

    it('does not believe an endpoint on another chain', async () => {
        const chain = new FakeChain();
        chain.chainId = 97;
        bind(chain);
        await expect(reader(chain, { at: 0 })(KEY)).rejects.toThrow('the endpoint is on chain 97, not 56');
    });

    it('does not believe a ledger that asks for another credential', async () => {
        const chain = new FakeChain();
        chain.credential = STAND_IN;
        bind(chain);
        await expect(reader(chain, { at: 0 })(KEY)).rejects.toThrow('the ledger asks for another credential');
        expect(reads(chain)).toBe(0);
    });

    it('throws on an answer it cannot read, instead of guessing', async () => {
        const chain = new FakeChain();
        chain.garbled = true;
        await expect(reader(chain, { at: 0 })(KEY)).rejects.toThrow('cannot read');
    });

    it('refuses to be set up on BNB Chain with anything but the Agent ID contract, or on another chain', () => {
        expect(() => ledgerReader({ chainId: 56, ledger: LEDGER, credential: STAND_IN })).toThrow('must ask for the Agent ID contract');
        expect(() => ledgerReader({ chainId: 1, ledger: LEDGER, credential: AGENT_ID_CONTRACT })).toThrow('56');
        expect(() => ledgerReader({ chainId: 97, ledger: 'ledger', credential: STAND_IN })).toThrow('addresses');
    });
});
