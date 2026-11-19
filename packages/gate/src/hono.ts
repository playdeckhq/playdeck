import type { MiddlewareHandler } from 'hono';

import { refusalResponse } from './http';
import type { GateOptions, VerifiedAgent } from './types';
import { verifyRequest } from './verify';

export type GateVariables = { agent: VerifiedAgent | null };

/** Hono middleware. The verified caller is at `c.get('agent')`. */
export function gate(options: GateOptions): MiddlewareHandler<{ Variables: GateVariables }> {
    return async (c, next) => {
        const verdict = await verifyRequest(c.req.raw, options);
        if (!verdict.allowed) return refusalResponse(verdict, c.req.raw, options);
        c.set('agent', verdict.level === 'verified' ? verdict.agent : null);
        await next();
    };
}
