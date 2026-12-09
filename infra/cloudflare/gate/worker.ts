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
    // Playdeck Market's escrow instance, "<index>,<subindex>". Unset, the gate sponsors and reads no escrow.
    'ESCROW_CONTRACT',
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
    async fetch(request, env) {
        // On a server these routes are closed at the front door and the API reaches them inside the machine.
        // Here the API reaches the gateway over the same address as everyone else, so the door opens for the
        // gate key alone. The gateway checks the key again on each of these routes.
        if (INTERNAL.test(new URL(request.url).pathname)) {
            const key = request.headers.get('X-Gate-Key');
            if (key === null || !timingSafeEqual(key, env.GATEWAY_KEY)) return new Response(null, { status: 404 });
        }
        return passedOn(new URL(request.url).pathname, await getContainer(env.PERSONA_GATE).fetch(request));
    },
} satisfies ExportedHandler<Env>;

/**
 * The container library answers 500 in plain text of its own when it cannot hand a request to the gateway: the
 * container is starting, or is being replaced by a deploy ("Failed to start container", "Container suddenly
 * disconnected"). That is what a paid call got on 8 Dec in the middle of a deploy, before any 402. The gateway's own
 * 500s are always JSON (services/gateway/src/app.ts onError), so a plain one is the platform's, and the caller is
 * told to try again shortly instead of being handed a fault that looks like the gate's.
 */
async function passedOn(path: string, answer: Response): Promise<Response> {
    if (answer.status !== 500 || (answer.headers.get('content-type') ?? '').includes('application/json')) return answer;
    console.error(`the gate container could not take ${path}: ${(await answer.text()).slice(0, 300)}`);
    return Response.json(
        { error: 'gate_restarting', detail: 'The gate is starting or being replaced. Try again in a few seconds.' },
        { status: 503, headers: { 'Retry-After': '5', 'Cache-Control': 'no-store' } }
    );
}
