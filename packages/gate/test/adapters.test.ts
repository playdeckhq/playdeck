import type { AddressInfo } from 'node:net';

import { BADGE_HEADER, signEthereumRequest } from '@linkgate/core';
import express from 'express';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { gate as expressGate, type GatedRequest } from '../src/express';
import { gate as honoGate, type GateVariables } from '../src/hono';
import type { GateOptions } from '../src/types';
import { BASE_SEPOLIA, ETH_ACCOUNT, ETH_BADGE, ethCall, FakeRegistry, NOW, OWNER } from './fixtures';

describe('Hono', () => {
    const options: GateOptions = { network: 'testnet', reader: new FakeRegistry(), now: NOW };
    const app = new Hono<{ Variables: GateVariables }>();
    app.use('/v1/*', honoGate(options));
    app.get('/v1/report', (c) => c.json({ owner: c.get('agent')?.ownerAccount ?? null }));
    app.post('/v1/ask', async (c) => c.json({ heard: await c.req.json(), owner: c.get('agent')?.ownerAccount ?? null }));

    it('passes a verified caller on to the handler', async () => {
        const response = await app.request(await ethCall());
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ owner: OWNER });
    });

    it('leaves the body readable for the handler', async () => {
        const response = await app.request(await ethCall({ url: 'https://api.example.com/v1/ask', body: JSON.stringify({ ask: 'notes' }) }));
        expect(await response.json()).toEqual({ heard: { ask: 'notes' }, owner: OWNER });
    });

    it('turns an unsigned caller away', async () => {
        const response = await app.request('https://api.example.com/v1/report');
        expect(response.status).toBe(401);
        expect(((await response.json()) as { error: string }).error).toBe('agent_proof_required');
    });
});

describe('Express', () => {
    // Real time here: the request travels over a real socket.
    const options: GateOptions = { network: 'testnet', reader: new FakeRegistry() };
    const app = express();
    app.use(
        '/v1',
        express.json({
            verify: (req, _res, buffer) => {
                (req as GatedRequest).rawBody = buffer;
            },
        }),
        expressGate(options)
    );
    app.get('/v1/report', (req: GatedRequest, res) => {
        res.json({ owner: req.agent?.ownerAccount ?? null });
    });
    app.post('/v1/ask', (req: GatedRequest, res) => {
        res.json({ heard: req.body as unknown, owner: req.agent?.ownerAccount ?? null });
    });
    // A route whose parser threw the raw bytes away.
    app.post('/parsed/ask', express.json(), expressGate(options), (_req, res) => {
        res.json({ reached: true });
    });

    let origin = '';
    let server: ReturnType<typeof app.listen>;

    beforeAll(async () => {
        await new Promise<void>((resolve) => {
            server = app.listen(0, '127.0.0.1', () => resolve());
        });
        origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
        await new Promise<void>((resolve, reject) => server.close((error) => (error === undefined ? resolve() : reject(error))));
    });

    function signed(path: string, body?: string): Promise<Request> {
        const headers = new Headers({ [BADGE_HEADER]: ETH_BADGE, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) });
        const request = new Request(`${origin}${path}`, { method: body === undefined ? 'GET' : 'POST', headers, ...(body === undefined ? {} : { body }) });
        return signEthereumRequest(request, ETH_ACCOUNT, BASE_SEPOLIA);
    }

    it('passes a verified caller on to the handler', async () => {
        const response = await fetch(await signed('/v1/report?week=47'));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ owner: OWNER });
    });

    it('checks the body as it arrived and still hands the parsed body to the handler', async () => {
        const response = await fetch(await signed('/v1/ask', JSON.stringify({ ask: 'notes' })));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ heard: { ask: 'notes' }, owner: OWNER });
    });

    it('turns an unsigned caller away with the same answer as any other runtime', async () => {
        const response = await fetch(`${origin}/v1/report`);
        expect(response.status).toBe(401);
        expect(response.headers.get('www-authenticate')).toBe(`AgentProof realm="${origin}"`);
        expect(((await response.json()) as { error: string }).error).toBe('agent_proof_required');
    });

    it('refuses to guess when the body parser kept no raw bytes', async () => {
        const response = await fetch(await signed('/parsed/ask', JSON.stringify({ ask: 'notes' })));
        expect(response.status).toBe(500);
        expect(((await response.json()) as { error: string }).error).toBe('raw_body_required');
    });
});
