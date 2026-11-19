import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { readPrivateKey, readSolanaSecretKey } from '../src';

// A well-known test key, published with a popular Ethereum development tool. Never holds real funds.
const KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

describe('where the agent key comes from', () => {
    it('reads it from the environment', async () => {
        expect(await readPrivateKey('env:AGENT_KEY', { AGENT_KEY: ` ${KEY}\n` })).toBe(KEY);
        await expect(readPrivateKey('env:AGENT_KEY', {})).rejects.toThrow('AGENT_KEY is not set');
    });

    it('reads it from a file that holds the key alone, or JSON with a privateKey field', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'key-'));
        await writeFile(join(folder, 'plain'), `${KEY}\n`);
        await writeFile(join(folder, 'json'), JSON.stringify({ note: 'test key', privateKey: KEY }));
        await writeFile(join(folder, 'empty.json'), JSON.stringify({ note: 'no key here' }));
        expect(await readPrivateKey(`file:${join(folder, 'plain')}`)).toBe(KEY);
        expect(await readPrivateKey(`file:${join(folder, 'json')}`)).toBe(KEY);
        await expect(readPrivateKey(`file:${join(folder, 'empty.json')}`)).rejects.toThrow('no "privateKey" field');
    });

    it('refuses a key typed on the command line, and does not repeat it', async () => {
        const refusal = await readPrivateKey(KEY).catch((cause: Error) => cause.message);
        expect(refusal).toContain('never the key itself');
        expect(refusal).not.toContain(KEY.slice(2, 12));
    });

    it('refuses what is not a private key', async () => {
        await expect(readPrivateKey('env:AGENT_KEY', { AGENT_KEY: '0x1234' })).rejects.toThrow('not a 32-byte private key');
    });

    it('reads a Solana key in the form its own tools write, and nothing that is not one', async () => {
        const pair = Array.from({ length: 64 }, (_, index) => index);
        expect(await readSolanaSecretKey('env:SOLANA_KEY', { SOLANA_KEY: JSON.stringify(pair) })).toEqual(Uint8Array.from(pair));
        expect(await readSolanaSecretKey('env:SOLANA_KEY', { SOLANA_KEY: JSON.stringify({ secretKey: pair.slice(0, 32) }) })).toHaveLength(32);
        await expect(readSolanaSecretKey('env:SOLANA_KEY', { SOLANA_KEY: 'not json' })).rejects.toThrow('JSON list of numbers');
        await expect(readSolanaSecretKey('env:SOLANA_KEY', { SOLANA_KEY: JSON.stringify(pair.slice(0, 10)) })).rejects.toThrow('64 numbers');
        await expect(readSolanaSecretKey('env:SOLANA_KEY', { SOLANA_KEY: JSON.stringify([...pair.slice(0, 63), 999]) })).rejects.toThrow('64 numbers');
        await expect(readSolanaSecretKey(JSON.stringify(pair))).rejects.toThrow('never the key itself');
    });
});
