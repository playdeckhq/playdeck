import { Container, getContainer } from '@cloudflare/containers';

import { settings } from '../src/environment';

const GATEWAY_SETTINGS = [
    'GATEWAY_KEY',
    'GATEWAY_UPSTREAM',
    'GATEWAY_PUBLIC_ORIGIN',
    'GATEWAY_REQUESTS_PER_MINUTE',
    'GATEWAY_LINK_URL',
    'GATEWAY_LOG_SUPABASE_URL',
    'GATEWAY_LOG_SUPABASE_KEY',
    'GATEWAY_SPONSOR_EXPORT',
    'GATEWAY_ANCHOR_EXPORT',
    'GATEWAY_ANCHOR_EVERY_MINUTES',
    // Each of these keeps the gateway's own default until a value is set (services/gateway/src/main.ts).
    'GATEWAY_OPEN_LANES',
    'GATEWAY_OWNER_PROOF_DOCS_URL',
    'GATEWAY_VERIFIED_OWNER_DOCS_URL',
    'GATEWAY_PUBLIC_REQUESTS_PER_MINUTE',
    // The BNB Chain Agent ID lane (services/gateway/src/agentid.ts). It stays closed until a ledger is named.
    'GATEWAY_AGENT_ID_LEDGER',
    'GATEWAY_AGENT_ID_CHAIN',
    'GATEWAY_AGENT_ID_CREDENTIAL',
    'GATEWAY_AGENT_ID_RPC',
] as const;

// Matches the gateway's routes for the API alone: /internal and anything under it.
const INTERNAL = /^\/internal(\/|$)/;

// Secrets are not in the generated types, and this one the Worker reads itself.
declare global {
    interface Env {
        GATEWAY_KEY: string;
    }
}

export class PersonaGate extends Container<Env> {
    override defaultPort = 8010;
    // Anchoring runs on a timer inside the gateway, so while the gateway is asleep nothing is anchored. The
    // record is in the database all the same, and the next request wakes the gateway, which anchors again.
    override sleepAfter = '30m';

    constructor(ctx: DurableObjectState<{}>, env: Env) {
        super(ctx, env);
        this.envVars = settings(env, GATEWAY_SETTINGS);
    }
}

function timingSafeEqual(a: string, b: string): boolean {
    const encoder = new TextEncoder();
    const left = encoder.encode(a);
    const right = encoder.encode(b);
    if (left.byteLength !== right.byteLength) return false;
    return crypto.subtle.timingSafeEqual(left, right);
}

export default {
    fetch(request, env) {
        // On a server these routes are closed at the front door and the API reaches them inside the machine.
        // Here the API reaches the gateway over the same address as everyone else, so the door opens for the
        // gate key alone. The gateway checks the key again on each of these routes.
        if (INTERNAL.test(new URL(request.url).pathname)) {
            const key = request.headers.get('X-Gate-Key');
            if (key === null || !timingSafeEqual(key, env.GATEWAY_KEY)) return new Response(null, { status: 404 });
        }
        return getContainer(env.PERSONA_GATE).fetch(request);
    },
} satisfies ExportedHandler<Env>;
