import { REGISTRIES } from '@linkgate/core';

import type { GateOptions, Verdict } from './types';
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
    if (verdict.status === 401) {
        const requirement = proofRequirement(options);
        headers.set('WWW-Authenticate', `AgentProof realm="${new URL(request.url).origin}"`);
        headers.set('Agent-Proof-Required', base64url(JSON.stringify(requirement)));
        Object.assign(body, requirement);
    }
    if (verdict.retryAfterSeconds !== undefined) headers.set('Retry-After', String(verdict.retryAfterSeconds));
    return new Response(JSON.stringify(body), { status: verdict.status, headers });
}
