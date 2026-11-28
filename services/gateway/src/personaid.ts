import type { Context } from 'hono';

// Matches a user id as the app writes it: a UUID, 8-4-4-4-12 hex digits, in small letters only.
const PLAIN_USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The persona a route was called for, or null. A persona is called at one address: its id in small letters, written
 * plainly. The API would read capitals or percent-escapes as the same persona, while the owner's rule, price and call
 * list go by the id as written, so another spelling of it must not get past the gate.
 */
export function plainPersonaId(c: Context): string | null {
    const userId = c.req.param('userId') ?? '';
    if (!PLAIN_USER_ID.test(userId)) return null;
    return new URL(c.req.url).pathname.split('/').includes(userId) ? userId : null;
}
