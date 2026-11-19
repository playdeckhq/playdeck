import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BADGE_HEADER, signEthereumRequest } from '@linkgate/core';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { verifyRequest } from '../src/web';
import { OTHER_ETH_ACCOUNT } from './fixtures';

// Runs against Concordium testnet and the persona that `scripts/testnet-register.mjs` registered. It needs that
// persona's test key, which lives outside git, so it is skipped unless LIVE=1 and the key file exist.
const secrets = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'infra', 'local', 'secrets');
const personaFile = join(secrets, 'testnet-persona.json');
const agentFile = join(secrets, 'testnet-agent.json');
const live = process.env.LIVE === '1' && existsSync(personaFile) && existsSync(agentFile);

describe.skipIf(!live)('the gate against Concordium testnet', () => {
    const persona = live ? (JSON.parse(readFileSync(personaFile, 'utf8')) as { privateKey: `0x${string}` }) : null;
    const agent = live ? (JSON.parse(readFileSync(agentFile, 'utf8')) as { badge: string; owner: string; tokenId: string }) : null;
    const BASE_SEPOLIA = 84532;

    function call(account: Parameters<typeof signEthereumRequest>[1]): Promise<Request> {
        const request = new Request('https://gate.example/v1/report', { headers: { [BADGE_HEADER]: agent?.badge ?? '' } });
        return signEthereumRequest(request, account, BASE_SEPOLIA);
    }

    it('verifies a request signed by the registered persona and names its owner', async () => {
        if (persona === null || agent === null) throw new Error('live fixtures missing');
        const verdict = await verifyRequest(await call(privateKeyToAccount(persona.privateKey)), { network: 'testnet', require: { cardHash: true } });
        expect(verdict).toMatchObject({
            allowed: true,
            level: 'verified',
            agent: { badge: agent.badge, tokenId: BigInt(agent.tokenId), ownerAccount: agent.owner, scheme: 'erc8128', chain: 'eip155:84532' },
        });
    });

    it('refuses the same badge presented by a key that is not bound to it', async () => {
        expect(await verifyRequest(await call(OTHER_ETH_ACCOUNT), { network: 'testnet' })).toMatchObject({
            allowed: false,
            status: 403,
            error: 'key_mismatch',
        });
    });
});
