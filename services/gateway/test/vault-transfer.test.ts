import { AccountAddress, CcdAmount, DataBlob, SequenceNumber, Transaction, TransactionExpiry, buildBasicAccountSigner } from '@concordium/web-sdk';
import { Cbor, CborAccountAddress, CborMemo, TokenAmount, TokenId, TokenOperationType } from '@concordium/web-sdk/plt';
import type { PaymentPayload } from '@x402/core/types';
import type { FacilitatorClient } from '@x402/core/server';
import { describe, expect, it } from 'vitest';

import { NETWORK, apiSpendPolicy, playdeckMemo, receiptHashInMemo, spendTermsOf, withAllowList, withSpendPolicy, withoutOwnPayments, type SpendTerms } from '../src/pay';

// A transfer exactly as services/vault/vault.py signs it for a persona: these fields, signed with a key of 32 bytes
// of 0x22. Made by the vault's own code; if either side's encoding drifts, the signature below stops matching.
const PERSONA = '3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s';
const SELLER = '3PCgZjfKpq2RGZzoBrqwqJKuZkrr6Y7Ztiu9pyf2QQB9wN2BsL';
const SPONSOR = '2y57FyMyqAfY7X1SuSWJ5VMt1Z3ZgxbKt9w5mGoTwqA7YcpbXr';
const RECEIPT = 'c'.repeat(64);
const FROM_THE_VAULT = {
    version: 1,
    header: { sender: PERSONA, nonce: 4, expiry: 1800000000, executionEnergyAmount: 300, numSignatures: 1, sponsor: { account: SPONSOR, numSignatures: 1 } },
    payload: {
        type: 'transferWithMemo',
        toAddress: SELLER,
        memo: `0053${Buffer.from(playdeckMemo(RECEIPT)).toString('hex')}`,
        amount: '20000',
    },
    signatures: {
        sender: {
            '0': { '0': '2a92a7e96d48e5b93b2dd857e6f9575f5776ba093e49c1ca1c5c56e5f5a188237a1b1814b3787b14776921c65be81c638e93f9d545e1d03f46fb54985428270e' },
        },
    },
};

// The same persona paying the same seller 0.5 EUDemo (500000 in the token's smallest unit, 6 decimals), as
// vault.py sponsored_token_transfer builds and signs it: nonce 4, the same memo, the same 0x22 test key.
const EUDEMO_FROM_THE_VAULT = {
    version: 1,
    header: { sender: PERSONA, nonce: 4, expiry: 1800000000, executionEnergyAmount: 400, numSignatures: 1, sponsor: { account: SPONSOR, numSignatures: 1 } },
    payload: {
        type: 'tokenUpdate',
        tokenId: 'EUDemo',
        operations:
            '81a1687472616e73666572a3646d656d6fd81858537851706c61796465636b2072656365697074206363636363636363' +
            '636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636366616d6f756e74c482251a0007a12069726563697069656e74d99d73a201d99d71a10119039703582039cd9ff9da6714c3a223425d60ecba6f6038185c0a78c648e0746ae6a95e5176',
    },
    signatures: { sender: { '0': { '0': '7c163bf85b370f624c12e8eab9e82af598106db045aebd47f04339302fea4039713ab6282dc8c4d01ed0d227b97d271dc1b1c554883e167d098bb925eab18101' } } },
};

function payment(signedTransaction: unknown): PaymentPayload {
    return {
        x402Version: 2,
        payload: { signedTransaction },
        accepted: { scheme: 'exact', network: NETWORK, amount: '20000', asset: 'CCD', payTo: SELLER, maxTimeoutSeconds: 60, extra: { feePayer: SPONSOR } },
    };
}

describe('a transfer signed in the vault', () => {
    it('is the transfer the Concordium SDK builds and signs for the same fields', async () => {
        const built = Transaction.transfer({ toAddress: AccountAddress.fromBase58(SELLER), amount: CcdAmount.fromMicroCcd(20000n) }, new DataBlob(playdeckMemo(RECEIPT).slice().buffer))
            .addMetadata({ sender: AccountAddress.fromBase58(PERSONA), nonce: SequenceNumber.create(4n), expiry: TransactionExpiry.fromEpochSeconds(1800000000n) })
            .addSponsor(AccountAddress.fromBase58(SPONSOR))
            .build();
        const signed = await Transaction.sign(built, buildBasicAccountSigner('22'.repeat(32)));
        const json = JSON.parse(JSON.stringify(Transaction.toJSON(signed), (_key, value: unknown) => (typeof value === 'bigint' ? Number(value) : value)));
        expect(json).toEqual(FROM_THE_VAULT);
    });

    it('pays EUDemo with the token transfer the SDK builds and signs for the same fields', async () => {
        const operations = Cbor.encode([
            {
                [TokenOperationType.Transfer]: {
                    amount: TokenAmount.create(500000n, 6),
                    recipient: CborAccountAddress.fromAccountAddress(AccountAddress.fromBase58(SELLER)),
                    memo: CborMemo.fromString(`playdeck receipt ${RECEIPT}`),
                },
            },
        ]);
        const built = Transaction.tokenUpdate({ tokenId: TokenId.fromString('EUDemo'), operations })
            .addMetadata({ sender: AccountAddress.fromBase58(PERSONA), nonce: SequenceNumber.create(4n), expiry: TransactionExpiry.fromEpochSeconds(1800000000n) })
            .addSponsor(AccountAddress.fromBase58(SPONSOR))
            .build();
        const signed = await Transaction.sign(built, buildBasicAccountSigner('22'.repeat(32)));
        const json = JSON.parse(JSON.stringify(Transaction.toJSON(signed), (_key, value: unknown) => (typeof value === 'bigint' ? Number(value) : value)));
        expect(json).toEqual(EUDEMO_FROM_THE_VAULT);
        expect(Transaction.signableFromJSON(EUDEMO_FROM_THE_VAULT).version).toBe(1);
    });

    it('reads payee, amount, token and receipt hash out of the EUDemo transfer, and nothing out of a wrong one', () => {
        const eudemo = { ...payment(EUDEMO_FROM_THE_VAULT), accepted: { ...payment(FROM_THE_VAULT).accepted, asset: 'EUDemo', amount: '500000' } };
        expect(spendTermsOf(eudemo)).toEqual({ payer: PERSONA, payee: SELLER, amount: 500000n, asset: 'EUDemo', receiptHash: RECEIPT });
        // Two decimals where EUDemo has six: the amount would mean something else, so the transfer is not read.
        const wrongDecimals = Buffer.from(
            Cbor.encode([{ [TokenOperationType.Transfer]: { amount: TokenAmount.create(50n, 2), recipient: CborAccountAddress.fromAccountAddress(AccountAddress.fromBase58(SELLER)) } }]).bytes
        ).toString('hex');
        const other = (payload: Record<string, unknown>) => payment({ ...EUDEMO_FROM_THE_VAULT, payload: { ...EUDEMO_FROM_THE_VAULT.payload, ...payload } });
        expect(spendTermsOf(other({ operations: wrongDecimals }))).toBeNull();
        expect(spendTermsOf(other({ tokenId: 'EURR' }))).toBeNull();
        expect(spendTermsOf(other({ operations: 'zz' }))).toBeNull();
    });

    it('is read back by the SDK the way the facilitator reads it', () => {
        const signable = Transaction.signableFromJSON(FROM_THE_VAULT);
        expect(signable.version).toBe(1);
    });

    it('carries the approval receipt hash in its memo, and the policy reads it', () => {
        expect(receiptHashInMemo(FROM_THE_VAULT.payload.memo)).toBe(RECEIPT);
        expect(receiptHashInMemo('0006647400000000')).toBeNull();
        expect(receiptHashInMemo('zz')).toBeNull();
        expect(spendTermsOf(payment(FROM_THE_VAULT))).toEqual({ payer: PERSONA, payee: SELLER, amount: 20000n, asset: 'CCD', receiptHash: RECEIPT });
    });
});

/** A facilitator that would co-sign anything, and counts what reached it. */
function sponsor() {
    const reached = { verify: 0, settle: 0 };
    const client: FacilitatorClient = {
        verify: async () => {
            reached.verify += 1;
            return { isValid: true, payer: PERSONA };
        },
        settle: async () => {
            reached.settle += 1;
            return { success: true, transaction: 'f'.repeat(64), network: NETWORK, payer: PERSONA };
        },
        getSupported: async () => ({ kinds: [], extensions: [], signers: {} }),
    };
    return { client, reached };
}

describe('the sponsor asks before it co-signs', () => {
    it('co-signs a spend the policy approves', async () => {
        const { client, reached } = sponsor();
        const seen: SpendTerms[] = [];
        const guarded = withSpendPolicy(client, async (terms) => {
            seen.push(terms);
            return { allowed: true, reason: 'an approved spend' };
        });
        const request = payment(FROM_THE_VAULT);
        expect((await guarded.verify(request, request.accepted)).isValid).toBe(true);
        expect((await guarded.settle(request, request.accepted)).success).toBe(true);
        expect(reached).toEqual({ verify: 1, settle: 1 });
        expect(seen[0]?.receiptHash).toBe(RECEIPT);
    });

    it('does not co-sign what the policy refuses, or when the policy cannot be asked', async () => {
        const { client, reached } = sponsor();
        const request = payment(FROM_THE_VAULT);
        const refusing = withSpendPolicy(client, async () => ({ allowed: false, reason: 'no approved spend for this payee and amount' }));
        const verified = await refusing.verify(request, request.accepted);
        const settled = await refusing.settle(request, request.accepted);
        const unreachable = withSpendPolicy(client, async () => {
            throw new Error('down');
        });
        expect(verified).toMatchObject({ isValid: false, invalidReason: 'spend_not_approved: no approved spend for this payee and amount' });
        expect(settled).toMatchObject({ success: false, errorReason: 'spend_not_approved', transaction: '' });
        expect((await unreachable.settle(request, request.accepted)).success).toBe(false);
        expect(reached).toEqual({ verify: 0, settle: 0 });
    });

    it('never co-signs a payment from its own account, under any alias of it', async () => {
        const { client, reached } = sponsor();
        const guarded = withoutOwnPayments(client, SPONSOR);
        const ok = payment(FROM_THE_VAULT);
        expect((await guarded.verify(ok, ok.accepted)).isValid).toBe(true);
        // The same account written another way: the first 29 bytes kept, the last 3 changed.
        const bytes = new Uint8Array(AccountAddress.toBuffer(AccountAddress.fromBase58(SPONSOR)));
        bytes.set([0xff, 0xfe, 0xfd], 29);
        const alias = AccountAddress.toBase58(AccountAddress.fromBuffer(bytes.buffer));
        for (const payer of [SPONSOR, alias]) {
            const own = payment({ ...FROM_THE_VAULT, header: { ...FROM_THE_VAULT.header, sender: payer } });
            expect(await guarded.verify(own, own.accepted)).toMatchObject({ isValid: false, invalidReason: 'sponsor_cannot_pay' });
            expect(await guarded.settle(own, own.accepted)).toMatchObject({ success: false, errorReason: 'sponsor_cannot_pay', transaction: '' });
        }
        const unreadable = payment({ version: 1 });
        expect((await guarded.settle(unreadable, unreadable.accepted)).success).toBe(false);
        expect(reached).toEqual({ verify: 1, settle: 0 });
    });

    it('refuses a payment it cannot read', async () => {
        const { client } = sponsor();
        const guarded = withSpendPolicy(client, async () => ({ allowed: true, reason: '' }));
        const request = payment({ version: 1 });
        expect((await guarded.verify(request, request.accepted)).isValid).toBe(false);
    });

    it('asks the persona API with the gate key and the receipt hash', async () => {
        const asked: { url: string; key: string | null; body: unknown }[] = [];
        const send: typeof fetch = async (input, init) => {
            asked.push({ url: String(input), key: new Headers(init?.headers).get('X-Gate-Key'), body: JSON.parse(String(init?.body)) });
            return Response.json({ allowed: false, reason: 'no approved spend for this payee and amount' });
        };
        const policy = apiSpendPolicy('https://api.example', 'gate-key', send);
        const verdict = await policy({ payer: PERSONA, payee: SELLER, amount: 20000n, asset: 'CCD', receiptHash: RECEIPT });
        expect(verdict.allowed).toBe(false);
        expect(asked).toEqual([
            { url: 'https://api.example/api/budgets/spend-check', key: 'gate-key', body: { payer: PERSONA, payee: SELLER, amount: '20000', asset: 'CCD', memo_hash: RECEIPT } },
        ]);
        const failing = apiSpendPolicy('https://api.example', 'gate-key', async () => new Response('no', { status: 503 }));
        await expect(failing({ payer: PERSONA, payee: SELLER, amount: 1n, asset: 'CCD', receiptHash: null })).rejects.toThrow('503');
    });
});

describe('the sponsor and a token with an allow list', () => {
    const eudemo = (): PaymentPayload => ({ ...payment(EUDEMO_FROM_THE_VAULT), accepted: { ...payment(FROM_THE_VAULT).accepted, asset: 'EUDemo', amount: '500000' } });

    it('co-signs an EUDemo payment only when payer and payee are both on the list', async () => {
        const request = eudemo();
        const both = sponsor();
        expect((await withAllowList(both.client, { listed: async () => true }).verify(request, request.accepted)).isValid).toBe(true);
        expect(both.reached.verify).toBe(1);

        const sellerMissing = sponsor();
        const guarded = withAllowList(sellerMissing.client, { listed: async (account) => account === PERSONA });
        expect(await guarded.verify(request, request.accepted)).toMatchObject({ isValid: false, invalidReason: `not_on_allow_list: ${SELLER} is not on the EUDemo allow list yet` });
        expect(await guarded.settle(request, request.accepted)).toMatchObject({ success: false, errorReason: 'not_on_allow_list', transaction: '' });
        expect(sellerMissing.reached).toEqual({ verify: 0, settle: 0 });
    });

    it('does not ask about CCD, and co-signs nothing when the list cannot be read', async () => {
        const asked: string[] = [];
        const ccd = sponsor();
        const request = payment(FROM_THE_VAULT);
        expect((await withAllowList(ccd.client, { listed: async (account) => (asked.push(account), false) }).verify(request, request.accepted)).isValid).toBe(true);
        expect(asked).toEqual([]);
        const down = sponsor();
        const token = eudemo();
        const verdict = await withAllowList(down.client, { listed: async () => { throw new Error('node down'); } }).verify(token, token.accepted);
        expect(verdict).toMatchObject({ isValid: false, invalidReason: 'allow_list_unavailable: node down' });
        expect(down.reached.verify).toBe(0);
    });
});
