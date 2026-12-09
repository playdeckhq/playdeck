import { AccountAddress } from '@concordium/web-sdk';
import { FakeRegistry, NOW } from '@linkgate/gate/testing';
import { describe, expect, it } from 'vitest';

import { createGateway } from '../src/app';
import {
    decodeDealView,
    decodeEscrowEvent,
    escrowAddressFrom,
    escrowTransactionAnswer,
    idParameterHex,
    type EscrowNode,
    type EscrowTransaction,
} from '../src/escrow';

// The same bytes the contract's own test `wire_format_is_what_the_gateway_reads` pins
// (contracts/concordium/escrow/tests/tests.rs): accounts of 32 ones and 32 twos, 40 CCD, listing
// "lst_0123456789abcdef", deadline 1797984000000 ms, id 7.
const ONES = '01'.repeat(32);
const TWOS = '02'.repeat(32);
const AMOUNT = '005a620200000000';
const LISTING = '140000006c73745f30313233343536373839616263646566';
const DEADLINE = '009832a0a2010000';
const ID = '0700000000000000';
const BUYER = AccountAddress.toBase58(AccountAddress.fromBuffer(new Uint8Array(32).fill(1).buffer));
const SELLER = AccountAddress.toBase58(AccountAddress.fromBuffer(new Uint8Array(32).fill(2).buffer));
const CONTRACT = { index: 13001n, subindex: 0n };
const GATE_KEY = 'test-gate-key';
const HASH = 'ab'.repeat(32);

describe('the escrow setting', () => {
    it('reads an instance, and an empty setting as off', () => {
        expect(escrowAddressFrom('13001,0')).toEqual({ index: 13001n, subindex: 0n });
        expect(escrowAddressFrom(' 13001,0 ')).toEqual({ index: 13001n, subindex: 0n });
        expect(escrowAddressFrom(undefined)).toBeUndefined();
        expect(escrowAddressFrom('')).toBeUndefined();
    });

    it('refuses a malformed one instead of guessing', () => {
        for (const bad of ['13001', '<13001,0>', '13001, 0', 'a,b', '-1,0']) expect(() => escrowAddressFrom(bad)).toThrow('ESCROW_CONTRACT');
    });
});

describe('reading the escrow by hand', () => {
    it('writes a deal id the way the contract reads it', () => {
        expect(idParameterHex(7n)).toBe(ID);
        expect(idParameterHex(18_446_744_073_709_551_615n)).toBe('ff'.repeat(8));
    });

    it('reads a deal view', () => {
        expect(decodeDealView(`${ID}${ONES}${TWOS}${AMOUNT}${LISTING}${DEADLINE}01`)).toEqual({
            id: '7',
            buyer: BUYER,
            seller: SELLER,
            amount_micro_ccd: '40000000',
            listing: 'lst_0123456789abcdef',
            deadline: 1_797_984_000_000,
            state: 'released',
        });
        expect(decodeDealView(`${ID}${ONES}${TWOS}${AMOUNT}${LISTING}${DEADLINE}00`).state).toBe('funded');
        expect(decodeDealView(`${ID}${ONES}${TWOS}${AMOUNT}${LISTING}${DEADLINE}02`).state).toBe('refunded');
    });

    it('reads each event', () => {
        expect(decodeEscrowEvent(`00${ID}${ONES}${TWOS}${AMOUNT}${LISTING}${DEADLINE}`)).toEqual({
            type: 'opened',
            id: '7',
            buyer: BUYER,
            seller: SELLER,
            amount_micro_ccd: '40000000',
            listing: 'lst_0123456789abcdef',
            deadline: 1_797_984_000_000,
        });
        expect(decodeEscrowEvent(`01${ID}${ONES}${TWOS}${AMOUNT}`)).toEqual({ type: 'released', id: '7', buyer: BUYER, seller: SELLER, amount_micro_ccd: '40000000' });
        expect(decodeEscrowEvent(`02${ID}${ONES}${TWOS}${AMOUNT}${TWOS}`)).toEqual({ type: 'refunded', id: '7', buyer: BUYER, seller: SELLER, amount_micro_ccd: '40000000', by: SELLER });
    });

    it('refuses bytes that are not exactly one value', () => {
        const view = `${ID}${ONES}${TWOS}${AMOUNT}${LISTING}${DEADLINE}01`;
        expect(() => decodeDealView(view.slice(0, -2))).toThrow('ended early');
        expect(() => decodeDealView(`${view}00`)).toThrow('left over');
        expect(() => decodeDealView(`${ID}${ONES}${TWOS}${AMOUNT}${LISTING}${DEADLINE}03`)).toThrow('deal state');
        expect(() => decodeEscrowEvent(`03${ID}${ONES}${TWOS}${AMOUNT}`)).toThrow('event');
        expect(() => decodeEscrowEvent('zz')).toThrow('not hex');
        // A listing that claims more bytes than there are.
        expect(() => decodeDealView(`${ID}${ONES}${TWOS}${AMOUNT}ff000000${DEADLINE}01`)).toThrow('ended early');
    });
});

describe('what a transaction did to the escrow', () => {
    const opened = `00${ID}${ONES}${TWOS}${AMOUNT}${LISTING}${DEADLINE}`;

    it('names only the events the escrow itself logged', () => {
        const said: EscrowTransaction = {
            status: 'finalized',
            sender: BUYER,
            events: [
                { contract: '13001,0', hex: opened },
                // Another contract logging the same bytes proves nothing about the escrow.
                { contract: '9999,0', hex: opened },
            ],
        };
        const answer = escrowTransactionAnswer(said, CONTRACT);
        expect(answer.status).toBe('finalized');
        expect(answer.sender).toBe(BUYER);
        expect(answer.events).toHaveLength(1);
        expect(answer.events[0]).toMatchObject({ type: 'opened', id: '7' });
    });

    it('passes on pending and failed as they are', () => {
        expect(escrowTransactionAnswer({ status: 'pending' }, CONTRACT)).toEqual({ status: 'pending', events: [] });
        expect(escrowTransactionAnswer({ status: 'failed', reason: 'RejectedReceive -4' }, CONTRACT)).toEqual({ status: 'failed', reason: 'RejectedReceive -4', events: [] });
    });
});

describe('the escrow reader routes', () => {
    function gateway(node: EscrowNode | null) {
        const viewed: bigint[] = [];
        const app = createGateway({
            upstream: 'http://persona.internal:8000',
            gateKey: GATE_KEY,
            gate: { network: 'testnet', reader: new FakeRegistry(), now: NOW },
            fetch: async () => new Response('unused', { status: 500 }),
            ...(node === null
                ? {}
                : {
                      escrow: {
                          contract: CONTRACT,
                          node: {
                              view: async (contract, id) => {
                                  viewed.push(id);
                                  return node.view(contract, id);
                              },
                              transaction: (hash) => node.transaction(hash),
                          },
                      },
                  }),
        });
        return { app, viewed };
    }
    const keyed = { headers: { 'X-Gate-Key': GATE_KEY } };
    const chain: EscrowNode = {
        view: async (_contract, id) => (id === 7n ? { found: true, hex: `${ID}${ONES}${TWOS}${AMOUNT}${LISTING}${DEADLINE}00` } : { found: false }),
        transaction: async (hash) => (hash === HASH ? { status: 'finalized', sender: BUYER, events: [{ contract: '13001,0', hex: `01${ID}${ONES}${TWOS}${AMOUNT}` }] } : null),
    };

    it('reads a deal for the API only', async () => {
        const { app, viewed } = gateway(chain);
        expect((await app.request('/internal/escrow/deals/7')).status).toBe(401);
        expect(viewed).toHaveLength(0);
        const answer = await app.request('/internal/escrow/deals/7', keyed);
        expect(answer.status).toBe(200);
        expect(await answer.json()).toMatchObject({ id: '7', buyer: BUYER, seller: SELLER, amount_micro_ccd: '40000000', state: 'funded' });
        expect((await app.request('/internal/escrow/deals/8', keyed)).status).toBe(404);
    });

    it('refuses ids that are not a u64 without asking the node', async () => {
        const { app, viewed } = gateway(chain);
        for (const id of ['-1', 'x', '18446744073709551616', '1e3']) expect((await app.request(`/internal/escrow/deals/${id}`, keyed)).status).toBe(404);
        expect(viewed).toHaveLength(0);
    });

    it('reads what a transaction did, and says when the node does not know it', async () => {
        const { app } = gateway(chain);
        const answer = await app.request(`/internal/escrow/tx/${HASH.toUpperCase()}`, keyed);
        expect(answer.status).toBe(200);
        expect(await answer.json()).toEqual({ status: 'finalized', sender: BUYER, events: [{ type: 'released', id: '7', buyer: BUYER, seller: SELLER, amount_micro_ccd: '40000000' }] });
        expect((await app.request(`/internal/escrow/tx/${'cd'.repeat(32)}`, keyed)).status).toBe(404);
        expect((await app.request('/internal/escrow/tx/nothex', keyed)).status).toBe(404);
        expect((await app.request(`/internal/escrow/tx/${HASH}`)).status).toBe(401);
    });

    it('says the chain is unavailable rather than guess', async () => {
        const down: EscrowNode = {
            view: async () => {
                throw new Error('no node');
            },
            transaction: async () => {
                throw new Error('no node');
            },
        };
        const { app } = gateway(down);
        expect(await (await app.request('/internal/escrow/deals/7', keyed)).json()).toEqual({ error: 'chain_unavailable' });
        expect((await app.request(`/internal/escrow/tx/${HASH}`, keyed)).status).toBe(503);
        // Bytes that are no deal are not passed on either.
        const garbled = gateway({ ...chain, view: async () => ({ found: true, hex: '00' }) });
        expect((await garbled.app.request('/internal/escrow/deals/7', keyed)).status).toBe(503);
    });

    it('is not there when no escrow is set', async () => {
        const { app } = gateway(null);
        expect((await app.request('/internal/escrow/deals/7', keyed)).status).toBe(404);
        expect((await app.request(`/internal/escrow/tx/${HASH}`, keyed)).status).toBe(404);
    });
});
