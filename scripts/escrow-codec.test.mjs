// Run: node --test scripts/escrow-codec.test.mjs
// The hex below is what the contract's own test `wire_format_is_what_the_gateway_reads` pins.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AccountAddress } from '@concordium/web-sdk';

import { argumentsOf, decodeDealView, decodeEvent, deliverParameterHex, errorName, idParameterHex, instanceOf, openParameterHex } from './escrow-codec.mjs';

const ONES = '01'.repeat(32);
const TWOS = '02'.repeat(32);
const AMOUNT = '005a620200000000';
const LISTING = '140000006c73745f30313233343536373839616263646566';
const DEADLINE = '009832a0a2010000';
const ID = '0700000000000000';
const HASH = 'ab'.repeat(32);
const AT = '00cc7286a2010000';
const account = (byte) => AccountAddress.toBase58(AccountAddress.fromBuffer(new Uint8Array(32).fill(byte).buffer));
const BUYER = account(1);
const SELLER = account(2);

test('writes the parameters the contract reads', () => {
    assert.equal(openParameterHex({ seller: SELLER, listing: 'lst_0123456789abcdef', deadlineMs: 1_797_984_000_000 }), `${TWOS}${LISTING}${DEADLINE}`);
    assert.equal(idParameterHex(7), ID);
    assert.equal(deliverParameterHex(7, HASH.toUpperCase()), `${ID}${HASH}`);
    assert.throws(() => deliverParameterHex(7, 'ab'), /64 hex digits/);
    assert.throws(() => openParameterHex({ seller: SELLER, listing: 'a'.repeat(65), deadlineMs: 1 }), /longer than 64 bytes/);
});

test('reads a deal and each event', () => {
    assert.deepEqual(decodeDealView(`${ID}${ONES}${TWOS}${AMOUNT}${LISTING}${DEADLINE}00000000`), {
        id: '7',
        buyer: BUYER,
        seller: SELLER,
        amount_micro_ccd: '40000000',
        listing: 'lst_0123456789abcdef',
        deadline: 1_797_984_000_000,
        state: 'funded',
        delivered_at: null,
        delivery: null,
        disputed_once: false,
    });
    const disputed = decodeDealView(`${ID}${ONES}${TWOS}${AMOUNT}${LISTING}${DEADLINE}0401${AT}01${HASH}01`);
    assert.deepEqual([disputed.state, disputed.delivered_at, disputed.delivery, disputed.disputed_once], ['disputed', 1_797_552_000_000, HASH, true]);
    assert.throws(() => decodeDealView(`${ID}${ONES}${TWOS}${AMOUNT}${LISTING}${DEADLINE}00000002`), /neither 0 nor 1/);
    assert.deepEqual(decodeEvent(`04${ID}${ONES}`), { type: 'disputed', id: '7', by: BUYER });
    assert.equal(decodeEvent(`00${ID}${ONES}${TWOS}${AMOUNT}${LISTING}${DEADLINE}`).type, 'opened');
    assert.deepEqual(decodeEvent(`01${ID}${ONES}${TWOS}${AMOUNT}${TWOS}`), { type: 'released', id: '7', buyer: BUYER, seller: SELLER, amount_micro_ccd: '40000000', by: SELLER });
    assert.deepEqual(decodeEvent(`03${ID}${TWOS}${HASH}${AT}`), { type: 'delivered', id: '7', seller: SELLER, hash: HASH, at: 1_797_552_000_000 });
    assert.equal(decodeEvent(`02${ID}${ONES}${TWOS}${AMOUNT}${TWOS}`).by, SELLER);
    assert.throws(() => decodeEvent(`01${ID}${ONES}${TWOS}${AMOUNT}${ONES}00`), /left over/);
    assert.throws(() => decodeEvent(`01${ID}${ONES}${TWOS}${AMOUNT}`), /ended early/);
    assert.throws(() => decodeDealView(ID), /ended early/);
});

test('names reject codes and reads the command line', () => {
    assert.equal(errorName(-1), 'NotBuyer');
    assert.equal(errorName(-4), 'TooEarly');
    assert.equal(errorName(-10), 'NotFound');
    assert.equal(errorName(-16), 'NotDelivered');
    assert.equal(errorName(-17), 'ReviewNotOver');
    assert.equal(errorName(-18), 'AlreadyDelivered');
    assert.equal(errorName(-19), 'TooLate');
    assert.equal(errorName(-20), 'ReviewOver');
    assert.equal(errorName(-21), 'InDispute');
    assert.equal(errorName(-22), 'InDisputeEver');
    assert.equal(errorName(-23), '-23');
    assert.equal(errorName(-99), '-99');
    assert.deepEqual(argumentsOf(['open', '--seller', 'x', '--amount', '5']), { named: { seller: 'x', amount: '5' }, words: ['open'] });
    assert.throws(() => argumentsOf(['--seller']), /needs a value/);
    assert.deepEqual(instanceOf('13001,0'), { index: 13001n, subindex: 0n });
    assert.throws(() => instanceOf('13001'), /--contract/);
});
