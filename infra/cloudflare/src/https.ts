/**
 * One year. No includeSubDomains: each host under the domain is served by its own Worker or the site, and answers
 * for itself.
 */
export const HSTS = 'max-age=31536000';

/** A 301 to the same address over https when the request came in over plain http; null when it came in over https. */
export function redirectToHttps(request: Request): Response | null {
    const url = new URL(request.url);
    if (url.protocol !== 'http:') return null;
    url.protocol = 'https:';
    return new Response(null, { status: 301, headers: { Location: url.toString() } });
}

/** The answer with Strict-Transport-Security set, so a browser that saw it once never asks over plain http again. */
export function withHsts(response: Response): Response {
    // A WebSocket upgrade's answer is passed on as it is: it carries the socket, and HSTS on it would add nothing.
    if (response.status === 101) return response;
    const secured = new Response(response.body, response);
    secured.headers.set('Strict-Transport-Security', HSTS);
    return secured;
}
