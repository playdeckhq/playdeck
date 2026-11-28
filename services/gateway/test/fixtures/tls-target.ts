import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The name a test target answers to. Tests resolve it to 127.0.0.1 themselves. */
export const TARGET_HOST = 'target.test';

/**
 * A certificate for TARGET_HOST, made fresh for each run so no key is kept in the repository. It needs the
 * openssl command, which macOS and the CI image both have.
 */
export function testCertificate(): { cert: string; key: string } {
    const folder = mkdtempSync(join(tmpdir(), 'gate-tls-'));
    try {
        execFileSync(
            'openssl',
            ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', `/CN=${TARGET_HOST}`,
                '-addext', `subjectAltName=DNS:${TARGET_HOST}`, '-keyout', join(folder, 'key.pem'), '-out', join(folder, 'cert.pem')],
            { stdio: 'ignore' }
        );
        return { cert: readFileSync(join(folder, 'cert.pem'), 'utf8'), key: readFileSync(join(folder, 'key.pem'), 'utf8') };
    } finally {
        rmSync(folder, { recursive: true, force: true });
    }
}

export interface Seen {
    method: string;
    path: string;
    headers: IncomingMessage['headers'];
    body: string;
}

export type TargetHandler = (seen: Seen, response: ServerResponse) => void;

/** An https server on 127.0.0.1 that records what reached it and answers as the test says. */
export async function startTarget(tls: { cert: string; key: string }, handler: TargetHandler): Promise<{ origin: string; seen: Seen[]; close: () => Promise<void> }> {
    const seen: Seen[] = [];
    const server = createServer(tls, (request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
            const one = { method: request.method ?? '', path: request.url ?? '', headers: request.headers, body: Buffer.concat(chunks).toString('utf8') };
            seen.push(one);
            handler(one, response);
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return {
        origin: `https://${TARGET_HOST}:${port}`,
        seen,
        close: () =>
            new Promise<void>((resolve) => {
                server.closeAllConnections();
                server.close(() => resolve());
            }),
    };
}
