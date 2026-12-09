// Run: node --test scripts/escrow-codec.test.mjs
// The hex below is what the contract's own test `wire_format_is_what_the_gateway_reads` pins.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AccountAddress } from '@concordium/web-sdk';

import { argumentsOf, decodeDealView, decodeEvent, errorName, idParameterHex, instanceOf, openParameterHex } from './escrow-codec.mjs';

const ONES = '01'.repeat(32);
const TWOS = '02'.repeat(32);
const AMOUNT = '005a620200000000';
const LISTING = '140000006c73745f30313233343536373839616263646566';
const DEADLINE = '009832a0a2010000';
const ID = '0700000000000000';
const account = (byte) => AccountAddress.toBase58(AccountAddress.fromBuffer(new Uint8Array(32).fill(byte).buffer));
const BUYER = account(1);
const SELLER = account(2);

test('writes the parameters the contract reads', () => {
    assert.equal(openParameterHex({ seller: SELLER, listing: 'lst_0123456789abcdef', deadlineMs: 1_797_984_000_000 }), `${TWOS}${LISTING}${DEADLINE}`);
    assert.equal(idParameterHex(7), ID);
    assert.throws(() => openParameterHex({ seller: SELLER, listing: 'a'.repeat(65), deadlineMs: 1 }), /longer than 64 bytes/);
});

test('reads a deal and each event', () => {
    assert.deepEqual(decodeDealView(`${ID}${ONES}${TWOS}${AMOUNT}${LISTING}${DEADLINE}00`), {
        id: '7',
        buyer: BUYER,
        seller: SELLER,
        amount_micro_ccd: '40000000',
        listing: 'lst_0123456789abcdef',
        deadline: 1_797_984_000_000,
        state: 'funded',
    });
    assert.equal(decodeEvent(`00${ID}${ONES}${TWOS}${AMOUNT}${LISTING}${DEADLINE}`).type, 'opened');
    assert.deepEqual(decodeEvent(`01${ID}${ONES}${TWOS}${AMOUNT}`), { type: 'released', id: '7', buyer: BUYER, seller: SELLER, amount_micro_ccd: '40000000' });
    assert.equal(decodeEvent(`02${ID}${ONES}${TWOS}${AMOUNT}${TWOS}`).by, SELLER);
    assert.throws(() => decodeEvent(`01${ID}${ONES}${TWOS}${AMOUNT}00`), /left over/);
    assert.throws(() => decodeDealView(ID), /ended early/);
});

test('names reject codes and reads the command line', () => {
    assert.equal(errorName(-1), 'NotBuyer');
    assert.equal(errorName(-4), 'TooEarly');
    assert.equal(errorName(-10), 'NotFound');
    assert.equal(errorName(-99), '-99');
    assert.deepEqual(argumentsOf(['open', '--seller', 'x', '--amount', '5']), { named: { seller: 'x', amount: '5' }, words: ['open'] });
    assert.throws(() => argumentsOf(['--seller']), /needs a value/);
    assert.deepEqual(instanceOf('13001,0'), { index: 13001n, subindex: 0n });
    assert.throws(() => instanceOf('13001'), /--contract/);
});
