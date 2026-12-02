import { refusalResponse } from './http';
import type { AgentIdPerson, GateOptions, KnownPeer, VerifiedAgent } from './types';
import { verifyRequest } from './verify';

export { AGENT_ID_DOCS_URL, OWNER_PROOF_HEADER, proofRequirement, refusalResponse, type ProofRequirement } from './http';
export type * from './types';
export { AGENT_ID_RESTS_ON } from './types';
export { DEFAULT_MAX_PROOF_AGE_DAYS, verifyRequest } from './verify';
// The same bucket the public lane counts callers with, so a gateway's other public routes count them the same way.
export { OwnerLimiter } from './limiter';

/** A request the gate let through: by its badge, unverified during an outage, or by one of the open lanes. */
export type Admitted =
    | { agent: VerifiedAgent | null }
    | { agent: null; lane: 'peer'; peer: KnownPeer }
    | { agent: null; lane: 'public'; caller: string }
    // No `lane` key on purpose: code written before this lane tells the open lanes apart by that key, and must
    // go on treating everything else as "no verified owner here" until it learns to read `person`.
    | { agent: null; person: AgentIdPerson };

/**
 * For any runtime with the Fetch API. Returns the verified caller, `null` when the request was let through
 * unverified during a registry outage, the lane and who came through it when lanes are open, or the response
 * to send back.
 */
export async function guard(request: Request, options: GateOptions): Promise<Admitted | Response> {
    const verdict = await verifyRequest(request, options);
    if (!verdict.allowed) return refusalResponse(verdict, request, options);
    if (verdict.level === 'peer') return { agent: null, lane: 'peer', peer: verdict.peer };
    if (verdict.level === 'public') return { agent: null, lane: 'public', caller: verdict.caller };
    if (verdict.level === 'agent-id') return { agent: null, person: verdict.person };
    return { agent: verdict.level === 'verified' ? verdict.agent : null };
}
