import { ETH_BADGE, NOW } from '@linkgate/gate/testing';
import { describe, expect, it } from 'vitest';

import { testnetRecord } from '../../../packages/agent/test/ownerproof-node';
import { doorDemo } from '../demo/door';

// The gateway end to end, with the chain and the persona API held in memory (demo/door.ts): the owner's rule is
// read from the API, the gate decides from what Concordium proves, and the receipt says what the decision rested on.

describe('three callers at a door that asks for an adult owner', () => {
    it('turns away a caller with no badge and one whose owner proved nothing, each told what is missing, and lets in the third', async () => {
        const [none, badgeOnly, proved] = await doorDemo();

        expect(none).toMatchObject({ status: 401, told: null, body: { error: 'agent_proof_required', door: { level: 'facts', facts: ['adult'] }, extra: { buyerProof: ['adult'] } } });
        expect(none?.receipt).toMatchObject({ allowed: false, level: 'public', door: { level: 'facts', basis: 'asserted by the operator' } });

        expect(badgeOnly).toMatchObject({ status: 403, told: null, body: { error: 'owner_fact_missing', door: { level: 'facts', facts: ['adult'], maxProofAgeDays: 90 } } });
        // No public page explains the step yet, so it is told in words and no link is made up.
        expect(badgeOnly?.body).not.toHaveProperty('how');
        expect(String(badgeOnly?.body.message)).toContain('Concordium wallet');
        expect(badgeOnly?.receipt).toMatchObject({ allowed: false, badge: ETH_BADGE, error: 'owner_fact_missing', door: { level: 'facts', facts: ['adult'], basis: 'verified by Concordium' } });

        expect(proved).toMatchObject({ status: 200, body: { result: 'from the persona' }, told: { 'x-caller-lane': 'verified', 'x-verified-agent-badge': ETH_BADGE } });
        expect(proved?.receipt).toMatchObject({
            allowed: true,
            badge: ETH_BADGE,
            door: { level: 'facts', facts: ['adult'], proof: testnetRecord().anchors.record, provedOn: new Date(NOW() - 3 * 86_400_000).toISOString(), basis: 'verified by Concordium' },
        });
    });

    it('lets all three in when the owner set no rule, and writes the receipts as before', async () => {
        const answers = await doorDemo({ level: null });
        expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200]);
        expect(answers[0]?.receipt).not.toHaveProperty('door');
        expect(answers[1]?.receipt).not.toHaveProperty('door');
        // The third brought a proof nobody asked for. It is read, and the receipt says it was there.
        expect(answers[2]?.receipt?.door).toMatchObject({ level: 'verified', proof: testnetRecord().anchors.record });
    });

    it('lets only the badge callers in at "agents with a verified owner"', async () => {
        expect((await doorDemo({ level: 'verified' })).map((answer) => answer.status)).toEqual([401, 200, 200]);
    });
});
