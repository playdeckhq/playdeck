import { readFile } from 'node:fs/promises';

// Where the agent's private key comes from. Never the command line itself: what is typed there lands in the
// shell's history and in the process list, where other programs can read it.

// Matches a secp256k1 private key in hex: 0x followed by exactly 64 characters, each 0 to 9 or a to f.
const PRIVATE_KEY = /^0x[0-9a-fA-F]{64}$/;

const SOLANA_SEED_BYTES = 32;
// A Solana keypair file holds the seed followed by the public key.
const SOLANA_KEYPAIR_BYTES = 64;

/** The text behind `env:NAME` or `file:path`. Anything else is refused without being echoed: it may be a key typed by mistake. */
async function read(source: string, env: Record<string, string | undefined>): Promise<string> {
    if (source.startsWith('env:')) {
        const name = source.slice('env:'.length);
        const value = env[name];
        if (value === undefined || value.trim() === '') throw new Error(`the environment variable ${name} is not set`);
        return value.trim();
    }
    if (source.startsWith('file:')) return (await readFile(source.slice('file:'.length), 'utf8')).trim();
    throw new Error('name the key as env:NAME or file:path, never the key itself');
}

/**
 * Reads an Ethereum-style private key named as `env:NAME` or `file:path`. A file holds the key alone, or JSON
 * with a `privateKey` field.
 */
export async function readPrivateKey(source: string, env: Record<string, string | undefined> = process.env): Promise<`0x${string}`> {
    let raw = await read(source, env);
    if (raw.startsWith('{')) {
        const parsed = JSON.parse(raw) as { privateKey?: unknown };
        if (typeof parsed.privateKey !== 'string') throw new Error('the key file is JSON with no "privateKey" field');
        raw = parsed.privateKey.trim();
    }
    if (!PRIVATE_KEY.test(raw)) throw new Error('the key is not a 32-byte private key in hex, starting with 0x');
    return raw as `0x${string}`;
}

/**
 * Reads a Solana secret key named as `env:NAME` or `file:path`: a JSON list of 64 numbers, as Solana's own tools
 * write a keypair, or of the 32 numbers of the seed alone. JSON with a `secretKey` field holding such a list is
 * read too.
 */
export async function readSolanaSecretKey(source: string, env: Record<string, string | undefined> = process.env): Promise<Uint8Array> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(await read(source, env));
    } catch (cause) {
        if (cause instanceof SyntaxError) throw new Error('a Solana key is a JSON list of numbers, as in a keypair file', { cause });
        throw cause;
    }
    const list = Array.isArray(parsed) ? parsed : typeof parsed === 'object' && parsed !== null && 'secretKey' in parsed ? parsed.secretKey : null;
    const bytes = Array.isArray(list) && list.every((entry) => Number.isInteger(entry) && entry >= 0 && entry <= 255) ? (list as number[]) : null;
    if (bytes === null || (bytes.length !== SOLANA_SEED_BYTES && bytes.length !== SOLANA_KEYPAIR_BYTES)) {
        throw new Error('a Solana key is a JSON list of 64 numbers from 0 to 255, or of 32 for the seed alone');
    }
    return Uint8Array.from(bytes);
}

// Matches a bearer token as RFC 6750 section 2.1 allows it: letters, digits and -._~+/ with optional = padding.
const BEARER_TOKEN = /^[A-Za-z0-9\-._~+/]{8,512}=*$/;

/** Reads a bearer token an owner issued to this agent, named as `env:NAME` or `file:path`. */
export async function readPeerToken(source: string, env: Record<string, string | undefined> = process.env): Promise<string> {
    const token = await read(source, env);
    if (!BEARER_TOKEN.test(token)) throw new Error('the token is not a bearer token: letters, digits and -._~+/ only');
    return token;
}
