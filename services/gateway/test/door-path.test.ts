import { describe, expect, it } from 'vitest';

import { personaDoors } from '../src/door';

const USER = 'd5db3742-7e69-46fb-8b6d-411e4d477efe';
const RULE = { level: 'named', named: ['JyP9YKdMU6vqcwZE7jxPm'] };

function doors() {
    const asked: string[] = [];
    const door = personaDoors({
        upstream: 'http://api.test',
        gateKey: 'k',
        fetch: (async (address: string | URL | Request) => {
            asked.push(String(address));
            return Response.json(RULE);
        }) as typeof fetch,
    });
    return { door, asked };
}

const to = (path: string): Request => new Request(`https://gate.test${path}`, { method: 'POST' });

describe('finding the persona a request is addressed to', () => {
    it('reads the same rule however the user id is written', async () => {
        const { door, asked } = doors();
        // The routes take the id in capitals and with percent-escapes; each must reach the owner's rule.
        const escaped = `%64${USER.slice(1)}`;
        for (const id of [USER, USER.toUpperCase(), escaped]) {
            expect(await door(to(`/api/persona/${id}/a2a/v1`))).toMatchObject({ level: 'named' });
        }
        expect(await door(to(`/API/Persona/push/${USER.toUpperCase()}`))).toMatchObject({ level: 'named' });
        expect(asked).toEqual([`http://api.test/api/concordium/${USER}/door/reach`]);
    });

    it('lets nobody in at a persona address it cannot read', async () => {
        const { door, asked } = doors();
        await expect(door(to('/api/persona/not-a-user-id/a2a/v1'))).rejects.toThrow();
        await expect(door(to('/api/persona'))).rejects.toThrow();
        await expect(door(to('/api/persona/%E0%A4%A/a2a/v1'))).rejects.toThrow();
        expect(asked).toEqual([]);
    });

    it('has no rule for an address that is no persona', async () => {
        const { door } = doors();
        expect(await door(to('/g/abcdefgh1234/a2a'))).toBeNull();
        expect(await door(to('/health'))).toBeNull();
    });
});
