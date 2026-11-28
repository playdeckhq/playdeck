import { REGISTRIES } from '@linkgate/core';

import type { DoorNeeds, GateOptions, Verdict } from './types';
import { trustedRegistries } from './verify';

/** What a caller must bring to pass this gate. Sent with every 401, so an agent can read it and act. */
export interface ProofRequirement {
    scheme: 'linkgate';
    version: 1;
    network: string;
    registries: string[];
    accept: string[];
    require: { badge: true; owner: string[] };
    link?: string;
    docs?: string;
}

export function proofRequirement(options: GateOptions): ProofRequirement {
    return {
        scheme: 'linkgate',
        version: 1,
        network: REGISTRIES[options.network].caip2,
        registries: trustedRegistries(options),
        accept: ['erc8128', 'rfc9421-ed25519'],
        require: { badge: true, owner: options.require?.owner ?? [] },
        ...(options.linkUrl === undefined ? {} : { link: options.linkUrl }),
        ...(options.docsUrl === undefined ? {} : { docs: options.docsUrl }),
    };
}

/** Where an Agent ID holder reads how to stand behind an agent's key, unless the gate names its own page. */
export const AGENT_ID_DOCS_URL = 'https://www.playdeck.co/agent-id';
/** The header a caller sends its owner's proof in: the record's address, or the record itself in base64url. */
export const OWNER_PROOF_HEADER = 'concordium-buyer-proof';

const DOOR_WORDS: Record<DoorNeeds['level'], string> = {
    anyone: 'anyone',
    verified: 'agents with a verified owner on Concordium',
    facts: 'agents whose owner proved a fact on Concordium',
    named: 'agents the owner of this service named',
};

/**
 * What a turned-away caller reads about the door: who it is for, what the owner behind the caller would have to
 * prove, and where that is explained. `extra.buyerProof` is the field name of x402 issue 4182, so an agent that
 * already reads that list in a payment requirement reads the same list here.
 */
function doorAnswer(needs: DoorNeeds, error: string, options: GateOptions): Record<string, unknown> {
    const wanted = needs.facts.join(', ');
    const message =
        error === 'owner_fact_stale'
            ? `The proof was made on ${(needs.provedOn ?? '').slice(0, 10)}. This door takes proofs made in the last ${needs.maxProofAgeDays} days. The owner proves again in their Concordium wallet.`
            : error === 'owner_fact_wrong_badge'
              ? 'The proof sent was made for another agent. A proof names one badge and counts only for it. The owner proves for this agent in their Concordium wallet.'
              : needs.level === 'facts'
                ? `This door is for ${DOOR_WORDS.facts}: ${wanted}. The owner proves it once in their Concordium wallet, with no detail shown. Then send the record's address in the ${OWNER_PROOF_HEADER} header, or serve it at /.well-known/concordium-proof.json beside the agent card.`
                : `This door is for ${DOOR_WORDS[needs.level]}.`;
    return {
        door: { level: needs.level, facts: needs.facts, maxProofAgeDays: needs.maxProofAgeDays, ...(needs.provedOn === undefined ? {} : { provedOn: needs.provedOn }) },
        ...(needs.facts.length === 0 ? {} : { extra: { buyerProof: needs.facts } }),
        message,
        // No public page explains this step yet, so the refusal says it in words and links only to a page the gate names.
        ...(options.ownerProofDocsUrl === undefined ? {} : { how: options.ownerProofDocsUrl }),
    };
}

/** Base64url without padding, the form HTTP header values are safe in. */
function base64url(text: string): string {
    return btoa(String.fromCharCode(...new TextEncoder().encode(text)))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replace(/=+$/, '');
}

/** The HTTP answer for a request the gate did not let through. */
export function refusalResponse(verdict: Extract<Verdict, { allowed: false }>, request: Request, options: GateOptions): Response {
    const headers = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    const body: Record<string, unknown> = { error: verdict.error };
    if (verdict.detail !== undefined) body.detail = verdict.detail;
    if (verdict.needs !== undefined) Object.assign(body, doorAnswer(verdict.needs, verdict.error, options));
    // Told only where it would help: the lane is open here, and this door takes it or has no rule against it.
    const takesAgentId = options.lanes?.agentId !== undefined && (verdict.needs === undefined || verdict.needs.level === 'anyone' || verdict.needs.agentId === true);
    if (takesAgentId && verdict.status === 401) {
        body.agentId = {
            message:
                verdict.error === 'agent_id_not_bound'
                    ? 'No Agent ID holder stands behind this key. The holder binds it once, with one call on BNB Chain that moves no money. Then sign each request with the same key and send no badge.'
                    : 'This door also takes an agent whose person holds an Agent ID on BNB Chain: sign each request with a key the holder bound, and send no badge.',
            how: options.agentIdDocsUrl ?? AGENT_ID_DOCS_URL,
        };
    }
    if (verdict.status === 401) {
        const requirement = proofRequirement(options);
        // A rule for this one request may ask for facts the gate's standing setup does not. The caller is told those.
        if (verdict.needs !== undefined && verdict.needs.facts.length > 0) requirement.require.owner = verdict.needs.facts;
        const realm = new URL(request.url).origin;
        // RFC 6750 §3: a caller whose token was refused is told so in its own scheme, and a gate that takes
        // peer tokens names that scheme beside its own, so a standard client knows a token would be heard.
        const bearer = verdict.error === 'bad_peer_token' ? `Bearer realm="${realm}", error="invalid_token"` : `Bearer realm="${realm}"`;
        const challenges = [`AgentProof realm="${realm}"`, ...(options.lanes?.peers === undefined ? [] : [bearer])];
        headers.set('WWW-Authenticate', challenges.join(', '));
        headers.set('Agent-Proof-Required', base64url(JSON.stringify(requirement)));
        Object.assign(body, requirement);
    }
    if (verdict.retryAfterSeconds !== undefined) headers.set('Retry-After', String(verdict.retryAfterSeconds));
    return new Response(JSON.stringify(body), { status: verdict.status, headers });
}
