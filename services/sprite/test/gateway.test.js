import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GatewayError, callConnector, listConnectors, readyConnectors } from '../src/gateway.js';

const BASE = 'https://api.sprites.dev/v1/gateway/github/conn_1';
const json = (value, status = 200) => async () => new Response(JSON.stringify(value), { status });

test('keeps ready connectors and leaves out ones still to set up', () => {
  const list = { a: [{ gateway_base_url: `${BASE}/`, display_name: 'work' }], b: [{ name: 'slack', setup_url: 'https://example.test' }] };
  assert.deepEqual(readyConnectors(list), [{ provider: 'github', name: 'work', baseUrl: BASE }]);
});

test('an empty or odd list gives no connectors', () => {
  for (const list of [null, [], {}, 'text', { a: null }]) assert.deepEqual(readyConnectors(list), []);
});

test('a refusal carries its status', async () => {
  await assert.rejects(listConnectors({ fetchImpl: json({}, 403) }), (error) => error instanceof GatewayError && error.status === 403);
});

test('a list that is not JSON is an error', async () => {
  await assert.rejects(listConnectors({ fetchImpl: async () => new Response('<html>') }), /not JSON/);
});

test('a network failure is an error with its reason', async () => {
  const fetchImpl = async () => { throw new Error('offline'); };
  await assert.rejects(listConnectors({ fetchImpl }), /gateway not reached: offline/);
});

test('calls carry no authorization header', async () => {
  let seen;
  const fetchImpl = async (url, init) => { seen = { url, init }; return new Response('{}'); };
  await callConnector({ baseUrl: BASE }, '/user', { method: 'POST', body: { a: 1 }, fetchImpl });
  assert.equal(seen.url, `${BASE}/user`);
  assert.deepEqual(Object.keys(seen.init.headers), ['Content-Type']);
});

test('refuses an address outside the gateway and a path that climbs out', async () => {
  const fetchImpl = async () => assert.fail('must not be called');
  await assert.rejects(callConnector({ baseUrl: 'https://evil.test/gateway' }, '/user', { fetchImpl }), /not a gateway address/);
  await assert.rejects(callConnector({ baseUrl: BASE }, '/../other', { fetchImpl }), /not a plain connector path/);
  await assert.rejects(callConnector({ baseUrl: BASE }, 'user', { fetchImpl }), /not a plain connector path/);
});
