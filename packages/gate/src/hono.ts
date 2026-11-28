import type { MiddlewareHandler } from 'hono';

import { refusalResponse } from './http';
import type { AgentIdPerson, GateOptions, KnownPeer, VerifiedAgent } from './types';
import { verifyRequest } from './verify';

export type GateVariables = { agent: VerifiedAgent | null; peer: KnownPeer | null; person: AgentIdPerson | null };

/**
 * Hono middleware. The verified caller is at `c.get('agent')`, a known peer at `c.get('peer')`, and the Agent ID
 * holder behind a caller's key at `c.get('person')`.
 */
export function gate(options: GateOptions): MiddlewareHandler<{ Variables: GateVariables }> {
    return async (c, next) => {
        const verdict = await verifyRequest(c.req.raw, options);
        if (!verdict.allowed) return refusalResponse(verdict, c.req.raw, options);
        c.set('agent', verdict.level === 'verified' ? verdict.agent : null);
        c.set('peer', verdict.level === 'peer' ? verdict.peer : null);
        c.set('person', verdict.level === 'agent-id' ? verdict.person : null);
        await next();
    };
}
