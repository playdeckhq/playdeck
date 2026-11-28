import { execFile } from 'node:child_process';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { ed25519 } from '@noble/curves/ed25519.js';
import { describe, expect, it } from 'vitest';

import { generateAgentKey, readSolanaSecretKey, solanaAgentKey, VERSION } from '../src';

const run = promisify(execFile);
const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts');
const TSX = join(import.meta.dirname, '..', 'node_modules', '.bin', 'tsx');

/** Runs the command line as a person would, and returns what it printed and how it ended. */
async function linkgate(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    try {
        const { stdout, stderr } = await run(TSX, [CLI, ...args], { env: { ...process.env, LINKGATE_AGENT_KEY: '' } });
        return { code: 0, stdout, stderr };
    } catch (cause) {
        const failed = cause as { code?: number; stdout?: string; stderr?: string };
        return { code: failed.code ?? -1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
    }
}

describe('keygen', () => {
    it('writes a key only its owner can read, in the form every --key file: reads', async () => {
        const path = join(await mkdtemp(join(tmpdir(), 'linkgate-')), 'agent.key');
        const made = await generateAgentKey(path);
        expect((await stat(path)).mode & 0o777).toBe(0o600);
        const secret = await readSolanaSecretKey(`file:${path}`);
        expect(secret).toHaveLength(64);
        const key = solanaAgentKey(secret);
        expect(key.publicKeyHex).toBe(made.publicKeyHex);
        expect(key.address).toBe(made.address);
        // The key signs CIS-8's statement bytes directly, which is what the solana-ed25519 scheme checks.
        const statement = new TextEncoder().encode('statement');
        const signature = Buffer.from(await key.signStatement(statement), 'hex');
        expect(ed25519.verify(signature, statement, Buffer.from(made.publicKeyHex, 'hex'))).toBe(true);
    });

    it('never writes over a file', async () => {
        const path = join(await mkdtemp(join(tmpdir(), 'linkgate-')), 'agent.key');
        await writeFile(path, 'an older key');
        await expect(generateAgentKey(path)).rejects.toMatchObject({ code: 'EEXIST' });
        expect(await readFile(path, 'utf8')).toBe('an older key');
    });

    it('from the command line, prints the public key and never the private one', async () => {
        const path = join(await mkdtemp(join(tmpdir(), 'linkgate-')), 'agent.key');
        const { code, stdout } = await linkgate('keygen', '--out', path);
        expect(code).toBe(0);
        const secret = await readSolanaSecretKey(`file:${path}`);
        const publicKeyHex = Buffer.from(secret.slice(32)).toString('hex');
        expect(stdout).toContain(publicKeyHex);
        expect(stdout).not.toContain(Buffer.from(secret.slice(0, 32)).toString('hex'));
        expect(stdout).not.toContain(JSON.stringify(Array.from(secret)));
        expect((await linkgate('keygen', '--out', path)).stderr).toContain('never written over');
    }, 30_000);

    it('lets link take such a key under a label of no chain, and still refuses a label that is not one', async () => {
        const path = join(await mkdtemp(join(tmpdir(), 'linkgate-')), 'agent.key');
        await generateAgentKey(path);
        const common = ['--key', `file:${path}`, '--name', 'Bot', '--description', 'A bot.', '--card-url', 'https://bot.example/card.json', '--owner-key-file', join(path, 'missing')];
        // Past the key check: it stops at the owner's wallet export, which does not exist. Nothing is sent.
        const accepted = await linkgate('link', '--chain', 'agent:local', ...common);
        expect(accepted.code).toBe(1);
        expect(accepted.stderr).not.toContain('--chain is');
        const refused = await linkgate('link', '--chain', 'not a label', ...common);
        expect(refused.code).toBe(2);
        expect(refused.stderr).toContain('--chain is');
        // An ed25519 key under an eip155 label would be a binding no verifier reads.
        expect((await linkgate('link', '--chain', 'eip155:84532', ...common)).stderr).toContain('not a 32-byte private key');
    }, 30_000);

    it('will not sign requests under a label a gate cannot check yet', async () => {
        const path = join(await mkdtemp(join(tmpdir(), 'linkgate-')), 'agent.key');
        await generateAgentKey(path);
        const { code, stderr } = await linkgate('fetch', 'https://bot.example/', '--key', `file:${path}`, '--chain', 'agent:local', '--badge', 'x');
        expect(code).toBe(2);
        expect(stderr).toContain('solana:<reference>');
    }, 30_000);
});

describe('the package', () => {
    it('says the version package.json gives', async () => {
        const manifest = JSON.parse(await readFile(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { version: string };
        expect(VERSION).toBe(manifest.version);
        expect((await linkgate('--version')).stdout.trim()).toBe(manifest.version);
    }, 30_000);
});
