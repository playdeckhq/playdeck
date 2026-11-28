import type { NextFunction, Request as ExpressRequest, RequestHandler, Response as ExpressResponse } from 'express';

import { refusalResponse } from './http';
import type { AgentIdPerson, GateOptions, KnownPeer, VerifiedAgent } from './types';
import { verifyRequest } from './verify';

/** What the gate adds to an Express request. */
export interface GatedRequest extends ExpressRequest {
    agent?: VerifiedAgent | null;
    /** The peer whose token let the request in, when the gate has a peer lane. */
    peer?: KnownPeer | null;
    /** The Agent ID holder behind the caller's key, when the gate has that lane. Not a verified owner on Concordium. */
    person?: AgentIdPerson | null;
    /** The body exactly as it arrived. Set it with `express.json({ verify: (req, _res, buf) => { req.rawBody = buf } })`. */
    rawBody?: Buffer;
}

const BODILESS = new Set(['GET', 'HEAD']);

/**
 * The bytes of the body as they arrived. A signature covers those bytes, so a body that was parsed and
 * re-serialised cannot be checked. Returns `null` when the bytes are gone.
 */
function rawBodyOf(req: GatedRequest): Buffer | null {
    if (BODILESS.has(req.method)) return Buffer.alloc(0);
    if (Buffer.isBuffer(req.rawBody)) return req.rawBody;
    if (Buffer.isBuffer(req.body)) return req.body;
    const length = Number(req.headers['content-length'] ?? 0);
    return length === 0 && req.headers['transfer-encoding'] === undefined ? Buffer.alloc(0) : null;
}

function toFetchRequest(req: GatedRequest, body: Buffer): Request {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
        if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    }
    // Behind a proxy, set Express's "trust proxy" so that protocol and host are the ones the caller signed.
    const url = `${req.protocol}://${req.get('host') ?? 'localhost'}${req.originalUrl}`;
    return new Request(url, { method: req.method, headers, ...(body.length > 0 ? { body: new Uint8Array(body) } : {}) });
}

/**
 * Express middleware. The verified caller is at `req.agent`. Mount it after a body parser that keeps the raw
 * bytes: `express.raw({ type: '*\/*' })`, or a JSON parser with the `verify` hook shown on `GatedRequest.rawBody`.
 */
export function gate(options: GateOptions): RequestHandler {
    return (req: GatedRequest, res: ExpressResponse, next: NextFunction): void => {
        const body = rawBodyOf(req);
        if (body === null) {
            // A mistake in how the server is set up, not in the request. Refusing is the only safe answer.
            res.status(500).json({ error: 'raw_body_required', detail: 'the gate needs the request body as it arrived' });
            return;
        }
        const request = toFetchRequest(req, body);
        verifyRequest(request, options)
            .then(async (verdict) => {
                if (verdict.allowed) {
                    req.agent = verdict.level === 'verified' ? verdict.agent : null;
                    req.peer = verdict.level === 'peer' ? verdict.peer : null;
                    req.person = verdict.level === 'agent-id' ? verdict.person : null;
                    next();
                    return;
                }
                const response = refusalResponse(verdict, request, options);
                response.headers.forEach((value, name) => res.setHeader(name, value));
                res.status(response.status).send(await response.text());
            })
            .catch(next);
    };
}
