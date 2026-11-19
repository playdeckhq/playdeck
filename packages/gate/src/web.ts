import { refusalResponse } from './http';
import type { GateOptions, VerifiedAgent } from './types';
import { verifyRequest } from './verify';

export { proofRequirement, refusalResponse, type ProofRequirement } from './http';
export type * from './types';
export { verifyRequest } from './verify';

/**
 * For any runtime with the Fetch API. Returns the verified caller, `null` when the request was let through
 * unverified during a registry outage, or the response to send back.
 */
export async function guard(request: Request, options: GateOptions): Promise<{ agent: VerifiedAgent | null } | Response> {
    const verdict = await verifyRequest(request, options);
    if (!verdict.allowed) return refusalResponse(verdict, request, options);
    return { agent: verdict.level === 'verified' ? verdict.agent : null };
}
