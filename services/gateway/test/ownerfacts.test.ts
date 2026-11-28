import { ETH_BADGE, OWNER } from '@linkgate/gate/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { OwnerProofCheck } from '../../../packages/agent/src/ownerproof';
import { testnetRecord } from '../../../packages/agent/test/ownerproof-node';
import { doorRuleFrom, personaDoors } from '../src/door';
import { fetchPublicJson, isPublicAddress, ownerFactsFinder } from '../src/ownerfacts';
import { startTarget, TARGET_HOST, testCertificate, type TargetHandler } from './fixtures/tls-target';

const USER = '3c000ac7-9ca4-493c-8d8e-89cdc5d45b60';
const CARD = `https://agents.example/api/concordium/${USER}/agent-card.json`;
const BESIDE_CARD = `https://agents.example/api/concordium/${USER}/.well-known/concordium-proof.json`;
const AT_ROOT = 'https://agents.example/.well-known/concordium-proof.json';
const caller = { badge: ETH_BADGE, tokenId: 1258n, ownerAccount: OWNER, agentUri: CARD };
const record = testnetRecord();
const TEXT = JSON.stringify(record);

/** A finder over a small web held in memory, with a check that passes and counts how often it ran. */
function finder(pages: Record<string, string>, options: { pin?: string | null; ok?: boolean; clock?: { now: number } } = {}) {
    const fetched: string[] = [];
    const counts = { verified: 0 };
    const lookup = ownerFactsFinder({
        now: () => options.clock?.now ?? 0,
        fetchJson: async (address) => {
            fetched.push(address);
            return pages[address] ?? null;
        },
        pin: async () => options.pin ?? null,
        verify: async (): Promise<OwnerProofCheck> => {
            counts.verified += 1;
            const ok = options.ok ?? true;
            return { ok, badge: record.badge, account: record.account, proves: ['adult', 'eu-nationality'], provedOn: '2026-11-21T20:19:10.623Z', lines: ok ? [] : [{ id: 'owner_credential', ok: false }], checkedAt: '' };
        },
    });
    return { lookup, fetched, counts };
}

const call = (headers: Record<string, string> = {}): Request => new Request(`https://gate.example/api/persona/${USER}/a2a/v1`, { headers });

describe('finding a caller\'s owner proof', () => {
    it('takes a record carried in the request as base64url, without fetching anything', async () => {
        const { lookup, fetched } = finder({});
        const found = await lookup(caller, call({ 'concordium-buyer-proof': Buffer.from(TEXT).toString('base64url') }), 'offered');
        expect(found).toEqual({ ok: true, badge: record.badge, proves: ['adult', 'eu-nationality'], provedOn: '2026-11-21T20:19:10.623Z', record: record.anchors.record, source: 'request' });
        expect(fetched).toEqual([]);
    });

    it('fetches a record whose address is carried in the request', async () => {
        const { lookup, fetched } = finder({ 'https://files.example/proof.json': TEXT });
        expect(await lookup(caller, call({ 'concordium-buyer-proof': 'https://files.example/proof.json' }), 'required')).toMatchObject({ source: 'request', record: record.anchors.record });
        expect(fetched).toEqual(['https://files.example/proof.json']);
    });

    it('looks nowhere else when the door did not ask for a fact', async () => {
        const { lookup, fetched } = finder({ [BESIDE_CARD]: TEXT });
        expect(await lookup(caller, call(), 'offered')).toBeNull();
        expect(fetched).toEqual([]);
    });

    it('finds the record beside the registered card, then at the root of its host', async () => {
        expect(await finder({ [BESIDE_CARD]: TEXT }).lookup(caller, call(), 'required')).toMatchObject({ source: 'well-known' });
        const { lookup, fetched } = finder({ [AT_ROOT]: TEXT });
        expect(await lookup(caller, call(), 'required')).toMatchObject({ source: 'well-known' });
        expect(fetched).toEqual([BESIDE_CARD, AT_ROOT]);
    });

    it('names the pin as the source when the owner pinned that very record on the registry entry', async () => {
        expect(await finder({ [BESIDE_CARD]: TEXT }, { pin: record.anchors.record }).lookup(caller, call(), 'required')).toMatchObject({ source: 'pin' });
        expect(await finder({ [BESIDE_CARD]: TEXT }, { pin: 'f'.repeat(64) }).lookup(caller, call(), 'required')).toMatchObject({ source: 'well-known' });
    });

    it('hands on a proof that failed its check, with the check that failed, for the gate to refuse', async () => {
        expect(await finder({ [BESIDE_CARD]: TEXT }, { ok: false }).lookup(caller, call(), 'required')).toMatchObject({ ok: false, failed: 'owner_credential' });
    });

    it('passes over a file that is not an owner proof, such as another project\'s at the same address', async () => {
        const other = JSON.stringify({ type: 'concordium-x402-buyer-proof', version: 1, presentation: {} });
        const { lookup, counts } = finder({ [BESIDE_CARD]: other, [AT_ROOT]: 'not json' });
        expect(await lookup(caller, call({ 'concordium-buyer-proof': 'bm90IGpzb24' }), 'required')).toBeNull();
        expect(counts.verified).toBe(0);
    });

    it('checks a record once and remembers the answer by its text, for ten minutes', async () => {
        const clock = { now: 0 };
        const { lookup, counts } = finder({ [BESIDE_CARD]: TEXT }, { clock });
        await lookup(caller, call(), 'required');
        await lookup(caller, call(), 'required');
        expect(counts.verified).toBe(1);
        clock.now = 11 * 60 * 1000;
        await lookup(caller, call(), 'required');
        expect(counts.verified).toBe(2);
    });

    it('remembers for a minute that an agent serves no proof', async () => {
        const clock = { now: 0 };
        const { lookup, fetched } = finder({}, { clock });
        await lookup(caller, call(), 'required');
        await lookup(caller, call(), 'required');
        expect(fetched).toHaveLength(2);
        clock.now = 61_000;
        await lookup(caller, call(), 'required');
        expect(fetched).toHaveLength(4);
    });

    it('does not look beside a card that is not served over https', async () => {
        const { lookup, fetched } = finder({});
        expect(await lookup({ ...caller, agentUri: 'http://agents.example/card.json' }, call(), 'required')).toBeNull();
        expect(fetched).toEqual([]);
    });
});

describe('fetching from an address a stranger chose', () => {
    const tls = testCertificate();
    let answer: TargetHandler = (_seen, response) => response.end();
    let host: Awaited<ReturnType<typeof startTarget>>;
    beforeAll(async () => {
        host = await startTarget(tls, (seen, response) => answer(seen, response));
    });
    afterAll(() => host.close());

    // The test server stands in for a public host: 127.0.0.1 is let count as public, and nothing else is added.
    const LOCAL = '127.0.0.1';
    const local = () => ({ ca: tls.cert, allowAddress: (address: string) => isPublicAddress(address) || address === LOCAL, testPort: Number(new URL(host.origin).port) });
    const open = async () => [LOCAL];
    const page = (body: string, status = 200): TargetHandler => (_seen, response) => {
        response.writeHead(status, { 'Content-Type': 'application/json' });
        response.end(body);
    };

    it('knows which addresses are not on the public internet', () => {
        for (const address of ['10.0.0.1', '127.0.0.1', '169.254.169.254', '172.16.5.5', '192.168.1.1', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', '0.0.0.0']) {
            expect(isPublicAddress(address), address).toBe(false);
        }
        for (const address of ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946', '::ffff:93.184.216.34']) expect(isPublicAddress(address), address).toBe(true);
    });

    it('fetches a small file over https from a public host', async () => {
        answer = page('{"a":1}');
        expect(await fetchPublicJson(`https://${TARGET_HOST}/proof.json`, { ...local(), resolve: open })).toBe('{"a":1}');
        expect(host.seen.at(-1)?.path).toBe('/proof.json');
    });

    it('refuses http, another port, credentials, a private address, and a name that resolves to one', async () => {
        answer = page('{}');
        const before = host.seen.length;
        // The real address check here: only the test server's own name is let through to it.
        const strict = { ...local(), allowAddress: isPublicAddress };
        for (const address of ['http://agents.example/p.json', 'https://agents.example:8443/p.json', 'https://user:pw@agents.example/p.json', 'https://10.0.0.5/p.json', 'https://[::1]/p.json', 'file:///etc/passwd', 'not a url']) {
            expect(await fetchPublicJson(address, { ...strict, resolve: open }), address).toBeNull();
        }
        expect(await fetchPublicJson(`https://${TARGET_HOST}/p.json`, { ...strict, resolve: async () => ['93.184.216.34', '10.0.0.5'] })).toBeNull();
        expect(await fetchPublicJson(`https://${TARGET_HOST}/p.json`, { ...strict, resolve: open })).toBeNull();
        expect(host.seen.length).toBe(before);
    });

    it('connects to the address it checked, even when the name answers with a private one afterwards', async () => {
        answer = page('{"pinned":true}');
        const before = host.seen.length;
        const answers: string[] = [];
        // Public at the check, private for anyone who asks again: the DNS rebinding pattern.
        const rebinding = async () => {
            const given = answers.length === 0 ? LOCAL : '10.0.0.5';
            answers.push(given);
            return [given];
        };
        expect(await fetchPublicJson(`https://${TARGET_HOST}/p.json`, { ...local(), resolve: rebinding })).toBe('{"pinned":true}');
        expect(answers).toEqual([LOCAL]);
        expect(host.seen.length).toBe(before + 1);
    });

    it('gives up on an answer that is too large, not a 200, a redirect, or a host that fails', async () => {
        answer = page('x'.repeat(70_000));
        expect(await fetchPublicJson(`https://${TARGET_HOST}/p.json`, { ...local(), resolve: open })).toBeNull();
        answer = page('{}', 404);
        expect(await fetchPublicJson(`https://${TARGET_HOST}/p.json`, { ...local(), resolve: open })).toBeNull();
        answer = (_seen, response) => {
            response.writeHead(302, { Location: 'https://169.254.169.254/latest/meta-data/' });
            response.end();
        };
        expect(await fetchPublicJson(`https://${TARGET_HOST}/p.json`, { ...local(), resolve: open })).toBeNull();
        answer = (_seen, response) => response.socket?.destroy();
        expect(await fetchPublicJson(`https://${TARGET_HOST}/p.json`, { ...local(), resolve: open })).toBeNull();
    });
});

describe('the door rule of a persona', () => {
    it('reads the rule as the API answers it', () => {
        expect(doorRuleFrom({ level: null })).toBeNull();
        expect(doorRuleFrom({ level: 'facts', facts: ['adult', 'rich'], max_proof_age_days: 30 })).toEqual({ level: 'facts', facts: ['adult'], maxProofAgeDays: 30 });
        expect(doorRuleFrom({ level: 'named', named: [OWNER, 7] })).toEqual({ level: 'named', named: [OWNER] });
        expect(() => doorRuleFrom({ level: 'friends' })).toThrow('does not know');
        expect(() => doorRuleFrom(null)).toThrow('no door rule');
    });

    it('asks the API with the gate key, once per half minute, and only for a persona\'s address', async () => {
        const asked: { url: string; key: string | null }[] = [];
        const clock = { now: 0 };
        const doors = personaDoors({
            upstream: 'http://api.internal/',
            gateKey: 'gate-key',
            now: () => clock.now,
            fetch: async (url, init) => {
                asked.push({ url: String(url), key: new Headers(init?.headers).get('x-gate-key') });
                return Response.json({ level: 'verified' });
            },
        });
        expect(await doors(call())).toEqual({ level: 'verified' });
        expect(await doors(call())).toEqual({ level: 'verified' });
        expect(await doors(new Request('https://gate.example/health'))).toBeNull();
        expect(asked).toEqual([{ url: `http://api.internal/api/concordium/${USER}/door/reach`, key: 'gate-key' }]);
        clock.now = 31_000;
        await doors(call());
        expect(asked).toHaveLength(2);
    });

    it('throws when the rule cannot be read, so the gate lets nobody in', async () => {
        const doors = personaDoors({ upstream: 'http://api.internal', gateKey: 'k', fetch: async () => new Response('down', { status: 502 }) });
        await expect(doors(call())).rejects.toThrow('the API answered 502');
    });
});
