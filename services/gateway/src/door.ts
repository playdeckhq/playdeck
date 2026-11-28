import type { DoorLevel, DoorRule, OwnerFact } from '@linkgate/gate';

// The door rule of one persona, as its owner set it in the app. The API keeps the rules; the gate asks before it
// decides who may come in. The rule read here covers reaching the persona at all. What each caller may then ask
// of it, kind by kind, the API decides from the same rules and from what the gate tells it about the caller.

/** A rule is asked for on every call. Thirty seconds is how long an owner waits for a change to bite. */
const RULE_TTL_MS = 30_000;
const READ_TIMEOUT_MS = 5_000;
const LEVELS: readonly DoorLevel[] = ['anyone', 'verified', 'facts', 'named'];
const FACTS: readonly OwnerFact[] = ['adult', 'eu-residence', 'eu-nationality'];

// Matches the path of a persona's endpoints, "/api/persona/<user id>/…" or its MCP door "/mcp/<user id>", and
// captures the user id (a UUID), in either letter case: the routes take an id in either case and the API reads both
// as the same persona.
const PERSONA_PATH = /^\/(?:api\/persona\/(?:push\/)?|mcp\/)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i;
// Matches any path under "/api/persona" or "/mcp", in either letter case.
const UNDER_PERSONA = /^\/(?:api\/persona|mcp)(?:\/|$)/i;

/**
 * The persona a request is addressed to, or null for an address that is no persona's. The path is read the way the
 * routes and the API read it (percent-escapes decoded, letter case ignored), so the same persona written another
 * way cannot come out as "no persona" and walk past its owner's rule. A persona address this cannot read throws.
 */
function personaOf(request: Request): string | null {
    let path: string;
    try {
        path = decodeURIComponent(new URL(request.url).pathname);
    } catch (cause) {
        throw new Error('the address could not be read', { cause });
    }
    const userId = PERSONA_PATH.exec(path)?.[1];
    if (userId !== undefined) return userId.toLowerCase();
    if (UNDER_PERSONA.test(path)) throw new Error('a persona address with no user id in it');
    return null;
}

/** A rule as the API answers it, narrowed. `null` when the owner set none. Throws on an answer that is no rule. */
export function doorRuleFrom(said: unknown): DoorRule | null {
    if (typeof said !== 'object' || said === null) throw new Error('the API answered with no door rule');
    const { level, facts, named, max_proof_age_days: age, agent_id: agentId } = said as Record<string, unknown>;
    if (level === null || level === undefined) return null;
    if (!LEVELS.includes(level as DoorLevel)) throw new Error(`the API answered with a door level this gate does not know: ${String(level)}`);
    return {
        level: level as DoorLevel,
        ...(Array.isArray(facts) ? { facts: FACTS.filter((fact) => facts.includes(fact)) } : {}),
        ...(Array.isArray(named) ? { named: named.filter((name): name is string => typeof name === 'string') } : {}),
        ...(typeof age === 'number' && Number.isInteger(age) && age > 0 ? { maxProofAgeDays: age } : {}),
        // The owner's choice to also take agents an Agent ID holder stands behind. Anything but a plain true is a no.
        ...(agentId === true ? { agentId: true } : {}),
    };
}

export interface PersonaDoorsOptions {
    upstream: string;
    gateKey: string;
    fetch?: typeof fetch;
    /** Clock in milliseconds. Tests pass their own. */
    now?: () => number;
}

/**
 * The gate's `door` option for this gateway: finds the persona a request is addressed to and reads its rule from
 * the API, remembered for half a minute. A request to anything but a persona has no rule. A rule that cannot be
 * read throws, and the gate then lets nobody in: an owner who closed the door must not find it open in an outage.
 */
export function personaDoors(options: PersonaDoorsOptions): (request: Request) => Promise<DoorRule | null> {
    const send = options.fetch ?? fetch;
    const now = options.now ?? Date.now;
    const known = new Map<string, { at: number; rule: DoorRule | null }>();
    return async (request) => {
        const userId = personaOf(request);
        if (userId === null) return null;
        const cached = known.get(userId);
        if (cached !== undefined && now() - cached.at < RULE_TTL_MS) return cached.rule;
        const response = await send(`${options.upstream.replace(/\/$/, '')}/api/concordium/${userId}/door/reach`, {
            headers: { 'X-Gate-Key': options.gateKey },
            signal: AbortSignal.timeout(READ_TIMEOUT_MS),
        });
        if (!response.ok) throw new Error(`the API answered ${response.status}`);
        const rule = doorRuleFrom(await response.json());
        known.set(userId, { at: now(), rule });
        return rule;
    };
}
