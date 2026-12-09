// The API sets its own CORS headers (services/api/main.py). An answer the container never wrote itself, because it
// was starting, restarting after a deploy or not listening, carries none, so the browser hides it and the app can only
// say "the server could not be reached". Such answers get the same headers the API would have given, for the same
// origins, so the app sees a server error it can retry or explain.

/** The origins the API lets through: the app's own address, its extra addresses, and app.playdeck.co. */
export function allowedOrigins(frontendUrl: string | undefined, extraOrigins: string | undefined): Set<string> {
    const origins = new Set<string>(['https://app.playdeck.co']);
    for (const value of [frontendUrl ?? '', ...(extraOrigins ?? '').split(',')]) {
        const origin = value.trim().replace(/\/+$/, '');
        if (origin) origins.add(origin);
    }
    return origins;
}

/** The answer, with CORS headers added when the browser's origin is allowed and the answer has none of its own. */
export function withCors(request: Request, response: Response, origins: Set<string>): Response {
    const origin = request.headers.get('Origin');
    if (!origin || !origins.has(origin) || response.headers.has('Access-Control-Allow-Origin')) return response;
    const headers = new Headers(response.headers);
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Credentials', 'true');
    headers.append('Vary', 'Origin');
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** What the browser gets when the container could not be reached at all: a 503 it can read, worth retrying. */
export function unavailable(): Response {
    return new Response(JSON.stringify({ detail: 'The server is starting up. Try again in a few seconds.' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '3' },
    });
}
