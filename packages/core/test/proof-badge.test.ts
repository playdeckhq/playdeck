import { describe, expect, it } from 'vitest';

import { BADGE_HEADER, readBadgeHeader } from '../src/proof/badge';

const BADGE = 'JyP9Y8gHmf4U8QPMm1TkT';

describe('readBadgeHeader', () => {
    it('reads a short badge', () => {
        expect(readBadgeHeader(new Headers({ [BADGE_HEADER]: BADGE }))).toEqual({ ok: true, badge: BADGE, chain: null });
    });

    it('reads the CAIP-19 form and returns the short badge with the chain it names', () => {
        const caip = `ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:${BADGE}`;
        expect(readBadgeHeader(new Headers({ [BADGE_HEADER]: caip }))).toEqual({
            ok: true,
            badge: BADGE,
            chain: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
        });
    });

    it.each([[undefined], [''], ['   ']])('reports a missing header for %j', (value) => {
        const headers = new Headers(value === undefined ? {} : { [BADGE_HEADER]: value });
        expect(readBadgeHeader(headers)).toEqual({ ok: false, reason: 'badge_header_missing' });
    });

    it.each(['993', 'not a badge!', 'ccd:xyz/cis-2:abc'])('refuses %j, which is not a badge', (value) => {
        expect(readBadgeHeader(new Headers({ [BADGE_HEADER]: value }))).toEqual({ ok: false, reason: 'badge_header_invalid' });
    });
});
