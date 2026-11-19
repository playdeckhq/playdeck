import { BADGE_HEADER } from '@linkgate/core';

import type { AgentSigner } from './signer';

// A fetch that proves who is calling. It adds the agent's signature and its badge to a request, so a server
// with a gate in front of it can check on Concordium that an accountable owner stands behind the caller.
//
// It can wrap the x402 client's fetch, or be wrapped by it, so that one call both proves and pays.

/** The header a gate answers an unsigned caller with. Its presence is the gate asking for proof. */
const PROOF_REQUIRED_HEADER = 'Agent-Proof-Required';

export interface AgentFetchOptions {
    signer: AgentSigner;
    /** The agent's badge: its token address in Concordium's Agent Registry. */
    badge: string;
    /**
     * When to prove. `when-asked` (the default) sends a request plain first and proves only to a server that
     * answers by asking for proof, so a server that never asks never learns the badge. After a server has asked
     * once, every later request to it is proven straight away. `always` proves on every request.
     */
    prove?: 'when-asked' | 'always';
    /** The fetch to send with. Tests and callers that pay pass their own. */
    fetch?: typeof fetch;
}

export function createAgentFetch(options: AgentFetchOptions): typeof fetch {
    const send = options.fetch ?? fetch;
    const always = options.prove === 'always';
    // Origins that have asked for proof. Kept for the life of this fetch.
    const asked = new Set<string>();

    return async (input, init) => {
        const original = new Request(input, init);
        // The body is read once here. A second attempt, and the signature over the body, both need all of it.
        const body = original.body === null ? null : await original.arrayBuffer();
        const attempt = (): Request =>
            new Request(original.url, {
                method: original.method,
                headers: new Headers(original.headers),
                redirect: original.redirect,
                signal: original.signal,
                ...(body === null ? {} : { body }),
            });
        const proven = async (): Promise<Response> => {
            const request = attempt();
            request.headers.set(BADGE_HEADER, options.badge);
            return send(await options.signer.sign(request));
        };

        const origin = new URL(original.url).origin;
        if (always || asked.has(origin)) return proven();

        const plain = await send(attempt());
        if (plain.status !== 401 || !plain.headers.has(PROOF_REQUIRED_HEADER)) return plain;
        asked.add(origin);
        // The refusal is not handed to the caller, so its body is let go rather than left open.
        await plain.body?.cancel();
        // One proven attempt, whatever it answers. A server that refuses a proven request gets no third.
        return proven();
    };
}
