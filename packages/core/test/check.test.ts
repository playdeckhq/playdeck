import { describe, expect, it } from 'vitest';

import { checkAgent, parseQuery } from '../src/check';
import { RegistryError } from '../src/registry/service-reader';
import type { AgentRecord, CardCheck, ExternalKey, KeyBinding, RegistryReader } from '../src/types';
import { AGENT, BADGE, BINDING, EVM_ADDRESS } from './fixtures';

const CARD_OK: CardCheck = { fetched: true, hashMatches: true, issues: [] };

function reader(overrides: Partial<RegistryReader> = {}): RegistryReader {
    return {
        agentOf: async (tokenId: bigint): Promise<AgentRecord | null> => (tokenId === AGENT.tokenId ? AGENT : null),
        agentByBadge: async (badge: string): Promise<AgentRecord | null> => (badge === BADGE ? AGENT : null),
        agentByExternalKey: async (_key: ExternalKey): Promise<AgentRecord | null> => AGENT,
        ownerOfKey: async (_key: ExternalKey): Promise<KeyBinding | null> => BINDING,
        cardCheck: async (_badge: string): Promise<CardCheck> => CARD_OK,
        ...overrides,
    };
}

function line(check: Awaited<ReturnType<typeof checkAgent>>, id: string) {
    return check.lines.find((entry) => entry.id === id);
}

describe('parseQuery', () => {
    it('reads a token number, with or without a leading #', () => {
        expect(parseQuery('993')).toEqual({ kind: 'token', tokenId: 993n });
        expect(parseQuery(' #993 ')).toEqual({ kind: 'token', tokenId: 993n });
    });

    it('reads a badge in short and CAIP-19 form', () => {
        expect(parseQuery(BADGE)).toEqual({ kind: 'badge', badge: BADGE });
        expect(parseQuery(`ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:${BADGE}`)).toEqual({ kind: 'badge', badge: BADGE });
    });

    it.each(['', 'hello world', '0x1234', 'a'.repeat(200), '99999999999999999999', '<script>'])('rejects %j', (input) => {
        expect(parseQuery(input)).toEqual({ kind: 'invalid' });
    });
});

describe('checkAgent', () => {
    it('is verified when the agent is active and its key is still bound to the same owner', async () => {
        const check = await checkAgent(reader(), '993');
        expect(check.level).toBe('verified');
        expect(check.agent?.badge).toBe(BADGE);
        expect(check.derivedAddress?.toLowerCase()).toBe(EVM_ADDRESS);
        expect(check.lines.every((entry) => entry.ok === true)).toBe(true);
    });

    it('finds the same agent by badge', async () => {
        expect((await checkAgent(reader(), BADGE)).level).toBe('verified');
    });

    it('is registered for a native agent that carries no outside key', async () => {
        const { externalKey: _dropped, ...native } = AGENT;
        const check = await checkAgent(reader({ agentOf: async () => native }), '993');
        expect(check.level).toBe('registered');
        expect(line(check, 'key_linked')?.ok).toBeNull();
        expect(check.derivedAddress).toBeUndefined();
    });

    it('is revoked when the agent is revoked, without looking at the key', async () => {
        let asked = false;
        const check = await checkAgent(
            reader({
                agentOf: async () => ({ ...AGENT, status: 'Revoked' }),
                ownerOfKey: async () => {
                    asked = true;
                    return BINDING;
                },
            }),
            '993'
        );
        expect(check.level).toBe('revoked');
        expect(asked).toBe(false);
    });

    it('is broken when the key registry has no entry for the key', async () => {
        const check = await checkAgent(reader({ ownerOfKey: async () => null }), '993');
        expect(check.level).toBe('broken');
        expect(line(check, 'binding_active')?.ok).toBe(false);
    });

    it('is broken when the key entry is revoked', async () => {
        const check = await checkAgent(reader({ ownerOfKey: async () => ({ ...BINDING, status: 'Revoked' }) }), '993');
        expect(check.level).toBe('broken');
        expect(line(check, 'binding_active')?.ok).toBe(false);
    });

    it('is broken when the key was taken over by another account', async () => {
        const check = await checkAgent(reader({ ownerOfKey: async () => ({ ...BINDING, owner: '4UC8o4m8AgTxt5VBFMdLwMCwwJQVJwjesNzW7RPXkACynrULmd' }) }), '993');
        expect(check.level).toBe('broken');
        expect(line(check, 'same_owner')?.ok).toBe(false);
    });

    it('reports no record for an unknown agent', async () => {
        const check = await checkAgent(reader(), '12');
        expect(check.level).toBe('not_found');
        expect(check.agent).toBeUndefined();
    });

    it('calls a malformed input invalid without asking the registry', async () => {
        let asked = false;
        const check = await checkAgent(
            reader({
                agentByBadge: async () => {
                    asked = true;
                    return null;
                },
            }),
            'not a badge'
        );
        expect(check.level).toBe('invalid');
        expect(asked).toBe(false);
    });

    it('calls a badge the registry rejects invalid, since a wrong checksum is bad input', async () => {
        const check = await checkAgent(
            reader({
                agentByBadge: async () => {
                    throw new RegistryError('REGISTRY_REJECTED', 'invalid checksum');
                },
            }),
            'JyP9Y8gHmf4U8QPMm1TkX'
        );
        expect(check.level).toBe('invalid');
    });

    it('still answers about the agent when the card check fails', async () => {
        const check = await checkAgent(
            reader({
                cardCheck: async () => {
                    throw new RegistryError('REGISTRY_UNAVAILABLE', 'down');
                },
            }),
            '993'
        );
        expect(check.level).toBe('verified');
        expect(line(check, 'card_hash')?.ok).toBeNull();
    });

    it('flags a card that no longer matches its pinned hash', async () => {
        const check = await checkAgent(reader({ cardCheck: async () => ({ fetched: true, hashMatches: false, issues: [] }) }), '993');
        expect(check.level).toBe('verified');
        expect(line(check, 'card_hash')?.ok).toBe(false);
    });

    it('lets an outage surface as an error instead of a wrong answer', async () => {
        const down = reader({
            agentOf: async () => {
                throw new RegistryError('REGISTRY_UNAVAILABLE', 'down');
            },
        });
        await expect(checkAgent(down, '993')).rejects.toMatchObject({ code: 'REGISTRY_UNAVAILABLE' });
    });
});
