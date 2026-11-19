import { addressForKey, KeyError, sameKey } from './keys';
import { RegistryError } from './registry/service-reader';
import type { AgentCheck, AgentRecord, CardCheck, CheckLevel, CheckLine, KeyBinding, RegistryReader } from './types';

/** Characters of the Bitcoin base58 alphabet. A badge is a Base58Check string. */
const BADGE = /^[1-9A-HJ-NP-Za-km-z]{8,64}$/;
const DIGITS = /^[0-9]+$/;
/** Digits in the largest u64. Anything longer cannot be a token number. */
const MAX_TOKEN_DIGITS = 20;
/** CAIP-19 form of a badge: `ccd:<32 hex>/cis-2:<badge>`. */
const CAIP19 = /^ccd:[0-9a-f]{32}\/cis-2:([1-9A-HJ-NP-Za-km-z]{8,64})$/;
const MAX_U64 = (1n << 64n) - 1n;

export type ParsedQuery = { kind: 'token'; tokenId: bigint } | { kind: 'badge'; badge: string } | { kind: 'invalid' };

export function parseQuery(input: string): ParsedQuery {
    const query = input.trim().replace(/^#/, '');
    // An all-digit input is always meant as a token number. Without this, an over-long number would fall through
    // and be tried as a badge, because digits are valid base58 characters.
    if (DIGITS.test(query)) {
        if (query.length > MAX_TOKEN_DIGITS) return { kind: 'invalid' };
        const tokenId = BigInt(query);
        return tokenId <= MAX_U64 ? { kind: 'token', tokenId } : { kind: 'invalid' };
    }
    const caip = CAIP19.exec(query);
    if (caip?.[1] !== undefined) return { kind: 'badge', badge: caip[1] };
    if (BADGE.test(query)) return { kind: 'badge', badge: query };
    return { kind: 'invalid' };
}

function result(query: string, level: CheckLevel, lines: CheckLine[], extra: Partial<AgentCheck> = {}): AgentCheck {
    return { query, level, lines, checkedAt: new Date().toISOString(), ...extra };
}

function cardLine(card: CardCheck | null): CheckLine {
    if (card === null) return { id: 'card_hash', ok: null, detail: 'The card could not be checked right now.' };
    if (!card.fetched) return { id: 'card_hash', ok: null, detail: 'No card could be fetched for this agent.' };
    if (card.hashMatches === null) return { id: 'card_hash', ok: null, detail: 'No hash is pinned on chain yet.' };
    return card.hashMatches
        ? { id: 'card_hash', ok: true }
        : { id: 'card_hash', ok: false, detail: 'The published card differs from the hash pinned on chain.' };
}

function keysMatch(binding: KeyBinding, agent: AgentRecord): boolean {
    if (agent.externalKey === undefined) return false;
    try {
        return sameKey(binding.key, agent.externalKey);
    } catch (error) {
        // A key that is not a valid curve point cannot be the same key as anything.
        if (error instanceof KeyError) return false;
        throw error;
    }
}

function bindingLines(agent: AgentRecord, binding: KeyBinding | null): { lines: CheckLine[]; intact: boolean } {
    if (agent.externalKey === undefined) {
        return { lines: [{ id: 'key_linked', ok: null, detail: 'Native Concordium agent. No outside key is linked.' }], intact: true };
    }
    if (binding === null) {
        return {
            lines: [
                { id: 'key_linked', ok: true },
                { id: 'binding_active', ok: false, detail: 'The key registry has no active entry for this key.' },
            ],
            intact: false,
        };
    }
    const keyMatches = keysMatch(binding, agent);
    const active = binding.status === 'Active' && keyMatches;
    const sameOwner = binding.owner === agent.ownerAccount;
    const inactiveDetail = keyMatches ? 'The key entry is revoked.' : 'The key registry answered with a different key.';
    return {
        lines: [
            { id: 'key_linked', ok: true },
            active ? { id: 'binding_active', ok: true } : { id: 'binding_active', ok: false, detail: inactiveDetail },
            sameOwner
                ? { id: 'same_owner', ok: true }
                : { id: 'same_owner', ok: false, detail: 'The key now belongs to a different account than the agent.' },
        ],
        intact: active && sameOwner,
    };
}

/**
 * Looks an agent up and checks everything that can be checked without the agent being present:
 * that it is registered and active, and that any outside key it carries is still bound to the same owner.
 *
 * This does not prove that whoever presented the badge controls that key. That takes a signature (the gate).
 */
export async function checkAgent(reader: RegistryReader, input: string): Promise<AgentCheck> {
    const query = input.trim();
    const parsed = parseQuery(query);
    if (parsed.kind === 'invalid') return result(query, 'invalid', []);

    let agent: AgentRecord | null;
    try {
        agent = parsed.kind === 'token' ? await reader.agentOf(parsed.tokenId) : await reader.agentByBadge(parsed.badge);
    } catch (error) {
        // The registry rejects a badge whose checksum is wrong. That is a bad input, not an outage.
        if (error instanceof RegistryError && error.code === 'REGISTRY_REJECTED') return result(query, 'invalid', []);
        throw error;
    }
    if (agent === null) return result(query, 'not_found', [{ id: 'agent_found', ok: false }]);

    const found: CheckLine = { id: 'agent_found', ok: true };
    if (agent.status !== 'Active') {
        return result(query, 'revoked', [found, { id: 'agent_active', ok: false, detail: 'The owner or an operator revoked it.' }], { agent });
    }

    const [binding, card] = await Promise.all([
        agent.externalKey === undefined ? Promise.resolve(null) : reader.ownerOfKey(agent.externalKey),
        // The card is extra information. Losing it must not hide the answer about the agent itself.
        reader.cardCheck(agent.badge).catch(() => null),
    ]);
    const { lines, intact } = bindingLines(agent, binding);

    let derivedAddress: string | null = null;
    if (agent.externalKey !== undefined) {
        try {
            derivedAddress = addressForKey(agent.externalKey);
        } catch (error) {
            if (!(error instanceof KeyError)) throw error;
        }
    }

    const level: CheckLevel = !intact ? 'broken' : agent.externalKey === undefined ? 'registered' : 'verified';
    return result(query, level, [found, { id: 'agent_active', ok: true }, ...lines, cardLine(card)], {
        agent,
        ...(binding === null ? {} : { binding }),
        ...(derivedAddress === null ? {} : { derivedAddress }),
    });
}
