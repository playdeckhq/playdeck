import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TOOLS, handleMcp } from '../src/mcp.js';

const door = (overrides = {}) => ({ ask: async (q) => `answer to ${q}`, propose: async () => 'It waits for the owner.', version: '0.1.0', ...overrides });
const rpc = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, params });

test('it greets in a version both sides speak, and says what it is', async () => {
  const { result } = await handleMcp(rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'c', version: '1' } }), door());
  assert.equal(result.protocolVersion, '2025-03-26');
  assert.deepEqual(result.capabilities, { tools: { listChanged: false } });
  assert.equal(result.serverInfo.name, 'playdeck-replica');
  const newer = await handleMcp(rpc('initialize', { protocolVersion: '2099-01-01' }), door());
  assert.equal(newer.result.protocolVersion, '2025-06-18');
});

test('notifications get no answer, and broken messages get a protocol error', async () => {
  assert.equal(await handleMcp({ jsonrpc: '2.0', method: 'notifications/initialized' }, door()), null);
  assert.equal((await handleMcp([rpc('ping')], door())).error.code, -32600);
  assert.equal((await handleMcp({ id: 1, method: 'ping' }, door())).error.code, -32600);
  assert.equal((await handleMcp(rpc('resources/list'), door())).error.code, -32601);
});

test('it lists two tools and answers through the owner\'s replica', async () => {
  assert.deepEqual((await handleMcp(rpc('tools/list'), door())).result.tools.map((t) => t.name), TOOLS.map((t) => t.name));
  const { result } = await handleMcp(rpc('tools/call', { name: 'ask_replica', arguments: { question: ' How do they like pull requests? ' } }), door());
  assert.deepEqual(result, { content: [{ type: 'text', text: 'answer to How do they like pull requests?' }], isError: false });
});

test('a proposed fact is handed on whole, and bad input never reaches the replica', async () => {
  const proposed = [];
  const handlers = door({ propose: async (fact) => { proposed.push(fact); return 'It waits for the owner.'; } });
  const ok = await handleMcp(rpc('tools/call', { name: 'propose_fact', arguments: { subject: 'owner', relation: 'prefers', object: 'small pull requests' } }), handlers);
  assert.equal(ok.result.isError, false);
  assert.deepEqual(proposed, [{ subject: 'owner', relation: 'prefers', object: 'small pull requests' }]);
  const long = await handleMcp(rpc('tools/call', { name: 'propose_fact', arguments: { subject: 'owner', relation: 'is', object: 'x'.repeat(161) } }), handlers);
  assert.equal(long.error.code, -32602);
  const missing = await handleMcp(rpc('tools/call', { name: 'ask_replica', arguments: {} }), handlers);
  assert.equal(missing.error.code, -32602);
  assert.equal(proposed.length, 1);
});

test('a replica that cannot answer says why in the tool result', async () => {
  const { result } = await handleMcp(rpc('tools/call', { name: 'ask_replica', arguments: { question: 'hi' } }), door({ ask: async () => { throw new Error('no model connected'); } }));
  assert.deepEqual(result, { content: [{ type: 'text', text: 'It could not answer: no model connected' }], isError: true });
});

test('params and arguments that are not objects are the caller\'s fault, said in the protocol', async () => {
  const tools = { ask: async () => 'x', propose: async () => 'y', version: '1' };
  for (const message of [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: null },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: null },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'propose_fact', arguments: null } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'ask_replica', arguments: [] } },
  ]) assert.equal((await handleMcp(message, tools)).error.code, -32602);
});
