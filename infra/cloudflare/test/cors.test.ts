import assert from 'node:assert/strict';
import { test } from 'node:test';

import { allowedOrigins, unavailable, withCors } from '../src/cors';

const origins = allowedOrigins('https://app.playdeck.co/', 'https://old.playdeck.co, ');

test('an answer the container never wrote gets the API CORS headers for an allowed origin', () => {
    const request = new Request('https://api.playdeck.co/api/market/mine', { headers: { Origin: 'https://app.playdeck.co' } });
    const answer = withCors(request, new Response('down', { status: 503 }), origins);
    assert.equal(answer.status, 503);
    assert.equal(answer.headers.get('Access-Control-Allow-Origin'), 'https://app.playdeck.co');
    assert.equal(answer.headers.get('Access-Control-Allow-Credentials'), 'true');
    assert.match(answer.headers.get('Vary') ?? '', /Origin/);
});

test('extra origins from the settings are let through', () => {
    const request = new Request('https://api.playdeck.co/x', { headers: { Origin: 'https://old.playdeck.co' } });
    assert.equal(withCors(request, new Response('x'), origins).headers.get('Access-Control-Allow-Origin'), 'https://old.playdeck.co');
});

test('an origin the API does not allow gets nothing', () => {
    const request = new Request('https://api.playdeck.co/x', { headers: { Origin: 'https://evil.example' } });
    assert.equal(withCors(request, new Response('x'), origins).headers.get('Access-Control-Allow-Origin'), null);
});

test("the API's own CORS headers are left as they are", () => {
    const request = new Request('https://api.playdeck.co/x', { headers: { Origin: 'https://app.playdeck.co' } });
    const own = new Response('x', { headers: { 'Access-Control-Allow-Origin': 'https://app.playdeck.co', Vary: 'Origin' } });
    const answer = withCors(request, own, origins);
    assert.equal(answer, own);
});

test('a request with no origin is passed through unchanged', () => {
    const response = new Response('x');
    assert.equal(withCors(new Request('https://api.playdeck.co/x'), response, origins), response);
});

test('an unreachable container answers a readable 503 worth retrying', async () => {
    const answer = unavailable();
    assert.equal(answer.status, 503);
    assert.equal(answer.headers.get('Retry-After'), '3');
    assert.match(((await answer.json()) as { detail: string }).detail, /starting up/);
});
