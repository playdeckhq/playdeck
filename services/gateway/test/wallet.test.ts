import { generateKeyPairSync, randomBytes } from 'node:crypto';

import { AccountAddress, buildAccountSigner, signMessage, type AccountCredential, type AccountTransactionSignature } from '@concordium/web-sdk';
import { describe, expect, it } from 'vitest';

import { createGateway } from '../src/app';
import { checkSignature, parseSignature, parseSigned, type AccountKeys, type AccountReader } from '../src/wallet';

const GATE_KEY = 'test-gate-key';
const MESSAGE = 'Sign in to Playdeck\n\nNonce: 5f2c';
const ROUTE = 'http://gateway.internal/internal/wallet-signature';

/** A fresh Ed25519 key pair, each half as the 32 raw bytes in hex, which is how Concordium writes keys. */
function keyPair(): { secret: string; verify: string } {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    // Both encodings end in the raw key: the bytes before it only say which kind of key follows.
    const raw = (der: Buffer): string => der.subarray(der.length - 32).toString('hex');
    return { secret: raw(privateKey.export({ format: 'der', type: 'pkcs8' })), verify: raw(publicKey.export({ format: 'der', type: 'spki' })) };
}

/** An address with a checksum that holds and, as far as these tests go, no account behind it. */
function anAddress(): AccountAddress.Type {
    // The SDK wants the bytes as an ArrayBuffer of their own, not as a view into Node's shared pool.
    return AccountAddress.fromBuffer(Uint8Array.from(randomBytes(32)).buffer);
}

/** A credential holding these keys, of which `threshold` have to sign. Everything else is filler the check never reads. */
function credential(verifyKeys: string[], threshold = 1): AccountCredential {
    return {
        v: 0,
        value: {
            type: 'initial',
            contents: {
                ipIdentity: 0,
                credentialPublicKeys: { keys: Object.fromEntries(verifyKeys.map((verifyKey, index) => [index, { schemeId: 'Ed25519', verifyKey }])), threshold },
                policy: { validTo: '203012', createdAt: '202601', revealedAttributes: {} },
                regId: '00'.repeat(48),
            },
        },
    };
}

function account(credentials: AccountCredential[], accountThreshold = 1): AccountKeys {
    return {
        accountAddress: anAddress(),
        accountThreshold,
        accountCredentials: Object.fromEntries(credentials.map((entry, index) => [index, entry])),
    };
}

/** A chain with these accounts on it. Like a node, it answers for every alias of an account with the account itself. */
class FakeAccounts implements AccountReader {
    down = false;

    constructor(private readonly accounts: AccountKeys[]) {}

    async keysOf(asked: AccountAddress.Type): Promise<AccountKeys | null> {
        if (this.down) throw new Error('node unreachable');
        return this.accounts.find((known) => AccountAddress.isAlias(known.accountAddress, asked)) ?? null;
    }
}

/** One account with one key, and that key's signature on the message. */
async function signedIn() {
    const key = keyPair();
    const holder = account([credential([key.verify])]);
    const signature = await signMessage(holder.accountAddress, MESSAGE, buildAccountSigner(key.secret));
    return { key, holder, signature, chain: new FakeAccounts([holder]) };
}

describe('a message signed with a Concordium account', () => {
    it('is accepted when the key the chain holds for the account made the signature', async () => {
        const { holder, signature, chain } = await signedIn();
        expect(await checkSignature(chain, holder.accountAddress, MESSAGE, signature)).toEqual({
            valid: true,
            account: AccountAddress.toBase58(holder.accountAddress),
        });
    });

    it('is refused when the message is not the one that was signed', async () => {
        const { holder, signature, chain } = await signedIn();
        expect(await checkSignature(chain, holder.accountAddress, `${MESSAGE}0`, signature)).toEqual({ valid: false, reason: 'not_signed_by_account' });
    });

    it('is refused when another key made the signature', async () => {
        const { holder, chain } = await signedIn();
        const forged = await signMessage(holder.accountAddress, MESSAGE, buildAccountSigner(keyPair().secret));
        expect(await checkSignature(chain, holder.accountAddress, MESSAGE, forged)).toEqual({ valid: false, reason: 'not_signed_by_account' });
    });

    it('cannot be used for another account that has the same key', async () => {
        const { key, signature } = await signedIn();
        const other = account([credential([key.verify])]);
        // The signature covers the address it was made for, so it says nothing about any other account.
        expect(await checkSignature(new FakeAccounts([other]), other.accountAddress, MESSAGE, signature)).toEqual({
            valid: false,
            reason: 'not_signed_by_account',
        });
    });

    it('is refused for an address no account has', async () => {
        const { signature, chain } = await signedIn();
        expect(await checkSignature(chain, anAddress(), MESSAGE, signature)).toEqual({ valid: false, reason: 'no_such_account' });
    });

    it('is refused for an alias, so one account is one identity', async () => {
        const { key, holder, chain } = await signedIn();
        const alias = AccountAddress.getAlias(holder.accountAddress, 7);
        const signature = await signMessage(alias, MESSAGE, buildAccountSigner(key.secret));
        expect(await checkSignature(chain, alias, MESSAGE, signature)).toEqual({ valid: false, reason: 'not_the_account_address' });
    });

    it('needs as many credentials as the account asks for', async () => {
        const [first, second] = [keyPair(), keyPair()];
        const shared = account([credential([first.verify]), credential([second.verify])], 2);
        const chain = new FakeAccounts([shared]);

        const one = await signMessage(shared.accountAddress, MESSAGE, buildAccountSigner({ 0: { 0: first.secret } }));
        expect(await checkSignature(chain, shared.accountAddress, MESSAGE, one)).toEqual({ valid: false, reason: 'not_signed_by_account' });

        const both = await signMessage(shared.accountAddress, MESSAGE, buildAccountSigner({ 0: { 0: first.secret }, 1: { 0: second.secret } }));
        expect((await checkSignature(chain, shared.accountAddress, MESSAGE, both)).valid).toBe(true);
    });

    it('needs as many keys of a credential as the credential asks for', async () => {
        const [first, second] = [keyPair(), keyPair()];
        const holder = account([credential([first.verify, second.verify], 2)]);
        const chain = new FakeAccounts([holder]);

        const one = await signMessage(holder.accountAddress, MESSAGE, buildAccountSigner({ 0: { 0: first.secret } }));
        expect(await checkSignature(chain, holder.accountAddress, MESSAGE, one)).toEqual({ valid: false, reason: 'not_signed_by_account' });

        const both = await signMessage(holder.accountAddress, MESSAGE, buildAccountSigner({ 0: { 0: first.secret, 1: second.secret } }));
        expect((await checkSignature(chain, holder.accountAddress, MESSAGE, both)).valid).toBe(true);
    });

    it('is refused when it names a credential the account does not have', async () => {
        const { key, holder, chain } = await signedIn();
        const elsewhere = await signMessage(holder.accountAddress, MESSAGE, buildAccountSigner({ 3: { 0: key.secret } }));
        expect(await checkSignature(chain, holder.accountAddress, MESSAGE, elsewhere)).toEqual({ valid: false, reason: 'not_signed_by_account' });
    });
});

describe('reading a signature that came in as JSON', () => {
    const hex = 'ab'.repeat(64);

    it('takes what a wallet sends', () => {
        expect(parseSignature({ '0': { '0': hex.toUpperCase() } })).toEqual({ 0: { 0: hex } });
        expect(parseSignature({ '0': { '0': hex, '1': hex }, '255': { '0': hex } })).toEqual({ 0: { 0: hex, 1: hex }, 255: { 0: hex } });
    });

    it('does not let one signature be written twice under two spellings of the same number', () => {
        // Read with Number(), "0" and "00" are both credential 0. Taken as two, one signer would pass for two.
        expect(parseSignature({ '0': { '0': hex }, '00': { '0': hex } })).toBeNull();
        expect(parseSignature({ '0': { '0': hex, '0.0': hex } })).toBeNull();
        expect(parseSignature({ '0': { '0': hex }, ' 1': { '0': hex } })).toBeNull();
        expect(parseSignature({ '0': { '0': hex }, '1e0': { '0': hex } })).toBeNull();
    });

    it('takes nothing else', () => {
        const refused: unknown[] = [
            null,
            'signature',
            [],
            {},
            { '0': {} },
            { '0': hex },
            { '0': { '0': 'ab' } },
            { '0': { '0': `${hex}ab` } },
            { '0': { '0': 'zz'.repeat(64) } },
            { '256': { '0': hex } },
            { '-1': { '0': hex } },
            { '0': { '256': hex } },
            { '0': [hex] },
            { '0': Object.fromEntries(Array.from({ length: 33 }, (_, index) => [String(index), hex])) },
        ];
        for (const given of refused) expect(parseSignature(given), JSON.stringify(given)).toBeNull();
    });

    it('takes a request only with an address, a message and a signature', () => {
        const address = AccountAddress.toBase58(anAddress());
        const signature = { '0': { '0': hex } };
        expect(parseSigned({ account: address, message: MESSAGE, signature })).not.toBeNull();
        // A different last character breaks the checksum. The address is random, so it may already end in "1".
        const broken = `${address.slice(0, -1)}${address.endsWith('1') ? '2' : '1'}`;
        expect(parseSigned({ account: broken, message: MESSAGE, signature })).toBeNull();
        expect(parseSigned({ account: address, message: '', signature })).toBeNull();
        expect(parseSigned({ account: address, message: 'a'.repeat(2001), signature })).toBeNull();
        expect(parseSigned({ account: address, message: MESSAGE })).toBeNull();
        expect(parseSigned([address, MESSAGE, signature])).toBeNull();
    });
});

describe('asking the gateway to check a wallet signature', () => {
    function gateway(accounts?: AccountReader) {
        return createGateway({
            upstream: 'http://persona.internal:8000',
            gateKey: GATE_KEY,
            gate: { network: 'testnet' },
            ...(accounts === undefined ? {} : { accounts }),
        });
    }

    function ask(body: unknown, key: string | null = GATE_KEY): Request {
        return new Request(ROUTE, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(key === null ? {} : { 'X-Gate-Key': key }) },
            body: JSON.stringify(body),
        });
    }

    const sent = (holder: AccountKeys, signature: AccountTransactionSignature, message = MESSAGE) => ({
        account: AccountAddress.toBase58(holder.accountAddress),
        message,
        signature,
    });

    it('says yes, and names the account, for a signature that holds', async () => {
        const { holder, signature, chain } = await signedIn();
        const response = await gateway(chain).request(ask(sent(holder, signature)));
        expect(response.status).toBe(200);
        expect(response.headers.get('Cache-Control')).toBe('no-store');
        expect(await response.json()).toEqual({ valid: true, account: AccountAddress.toBase58(holder.accountAddress) });
    });

    it('says no, with the reason, for one that does not', async () => {
        const { holder, signature, chain } = await signedIn();
        const response = await gateway(chain).request(ask(sent(holder, signature, 'another message')));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ valid: false, reason: 'not_signed_by_account' });
    });

    it('is for the API only', async () => {
        const { holder, signature, chain } = await signedIn();
        expect((await gateway(chain).request(ask(sent(holder, signature), null))).status).toBe(401);
        expect((await gateway(chain).request(ask(sent(holder, signature), 'guessed'))).status).toBe(401);
    });

    it('refuses what is not a signed message', async () => {
        const { holder, chain } = await signedIn();
        const response = await gateway(chain).request(ask({ account: AccountAddress.toBase58(holder.accountAddress), message: MESSAGE, signature: { '0': { '00': 'ab' } } }));
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: 'bad_wallet_signature' });
    });

    it('signs nobody in on a guess when the chain cannot be read', async () => {
        const { holder, signature, chain } = await signedIn();
        chain.down = true;
        const response = await gateway(chain).request(ask(sent(holder, signature)));
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: 'chain_unavailable' });
    });

    it('does not exist on a gateway that reads no accounts', async () => {
        const { holder, signature } = await signedIn();
        expect((await gateway().request(ask(sent(holder, signature)))).status).toBe(404);
    });
});
