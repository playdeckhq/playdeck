// Serves app.playdeck.co, api.playdeck.co and gate.playdeck.co by passing each request to the matching Worker on
// workers.dev. The playdeck.co zone lives in a different Cloudflare account from those Workers, and a Worker custom
// domain must be in the same account as its zone, so this forwarder sits in the zone's account instead.
// Deployed by hand from the dashboard of the account that holds playdeck.co (it has no wrangler login).
const UPSTREAM = {
  'app.playdeck.co': 'persona-web.tech-ff1.workers.dev',
  'api.playdeck.co': 'persona-api.tech-ff1.workers.dev',
  'gate.playdeck.co': 'persona-gate.tech-ff1.workers.dev',
};

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const upstreamHost = UPSTREAM[url.hostname];
    if (!upstreamHost) return new Response('Not found', { status: 404 });

    const target = new URL(url.pathname + url.search, `https://${upstreamHost}`);
    const headers = new Headers(request.headers);
    // The upstream apps build absolute links and OAuth return addresses from these, so they answer with the
    // playdeck.co name the visitor used rather than their own workers.dev name.
    headers.set('X-Forwarded-Host', url.hostname);
    headers.set('X-Forwarded-Proto', 'https');

    const upstream = await fetch(target, {
      method: request.method,
      headers,
      body: request.body,
      // Redirects go back to the browser so their Location can be rewritten below.
      redirect: 'manual',
    });

    const response = new Response(upstream.body, upstream);
    const location = response.headers.get('Location');
    if (location) response.headers.set('Location', toPublicName(location));
    return response;
  },
};

// Turns any workers.dev address in a redirect back into its playdeck.co name, so the browser never leaves the domain.
function toPublicName(location) {
  let out = location;
  for (const [publicHost, upstreamHost] of Object.entries(UPSTREAM)) {
    out = out.split(`https://${upstreamHost}`).join(`https://${publicHost}`);
  }
  return out;
}
