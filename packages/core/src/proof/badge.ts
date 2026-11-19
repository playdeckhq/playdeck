import { parseQuery } from '../check';

/** The header in which a caller names its own badge. A signature says "this key signed"; the badge says who to check it against. */
export const BADGE_HEADER = 'Agent-Badge';

// Matches the CAIP-19 form of a badge and captures the chain it names: ccd:<32 hex characters>/cis-2:<badge>
const CAIP19_CHAIN = /^(ccd:[0-9a-f]{32})\/cis-2:/;

export type BadgeHeader =
    | { ok: true; badge: string; /** The chain the header names, or `null` when it carries the short badge only. */ chain: string | null }
    | { ok: false; reason: 'badge_header_missing' | 'badge_header_invalid' };

/**
 * Reads the caller's badge from a signed request. The header carries the short badge or its CAIP-19 form.
 * A bare agent number is refused: numbers are guessable, and the header must name one exact registry entry.
 */
export function readBadgeHeader(headers: Headers): BadgeHeader {
    const value = headers.get(BADGE_HEADER)?.trim();
    if (value === undefined || value === '') return { ok: false, reason: 'badge_header_missing' };
    const parsed = parseQuery(value);
    if (parsed.kind !== 'badge') return { ok: false, reason: 'badge_header_invalid' };
    return { ok: true, badge: parsed.badge, chain: CAIP19_CHAIN.exec(value)?.[1] ?? null };
}
