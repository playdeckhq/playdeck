import type { AgentCheck, CheckLevel, CheckLine } from '@linkgate/core';

/** A check in display form. Token numbers are strings so the value can be kept in state and serialized. */
export interface CheckPayload {
    query: string;
    level: CheckLevel;
    lines: CheckLine[];
    checkedAt: string;
    agent?: {
        tokenId: string;
        badge: string;
        ownerAccount: string;
        status: 'Active' | 'Revoked';
        agentUri?: string;
        registeredAt?: string;
        key?: { namespace: string; keyType: string; address?: string };
    };
}

export function toPayload(check: AgentCheck): CheckPayload {
    const { agent } = check;
    if (agent === undefined) return { query: check.query, level: check.level, lines: check.lines, checkedAt: check.checkedAt };
    const key =
        agent.externalKey === undefined
            ? undefined
            : {
                  namespace: agent.externalKey.namespace,
                  keyType: agent.externalKey.keyType,
                  ...(check.derivedAddress === undefined ? {} : { address: check.derivedAddress }),
              };
    return {
        query: check.query,
        level: check.level,
        lines: check.lines,
        checkedAt: check.checkedAt,
        agent: {
            tokenId: agent.tokenId.toString(),
            badge: agent.badge,
            ownerAccount: agent.ownerAccount,
            status: agent.status,
            ...(agent.agentUri === undefined ? {} : { agentUri: agent.agentUri }),
            ...(agent.registeredAt === undefined ? {} : { registeredAt: agent.registeredAt }),
            ...(key === undefined ? {} : { key }),
        },
    };
}
