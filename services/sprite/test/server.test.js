import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync, readdirSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { test } from 'node:test';
import { Jobs } from '../src/jobs.js';
import { makeServer } from '../src/server.js';
import { ORIGIN, RP_ID, device, world } from './helpers.js';

async function serve({ jobs, ...setup } = {}) {
  const made = world(setup);
  const server = makeServer(made.agent, { jobs }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const ask = (path, { body, method = body ? 'POST' : 'GET', cookie, origin = ORIGIN, type = 'application/json', raw, host = RP_ID, headers: more = {} } = {}) => new Promise((resolve, reject) => {
    const headers = { Host: host, ...(method === 'POST' && { 'Content-Type': type }), ...(method === 'POST' && origin && { Origin: origin }), ...(cookie && { Cookie: cookie }), ...more };
    const call = request({ port: server.address().port, path, method, headers }, async (response) => {
      const parts = [];
      for await (const part of response) parts.push(part);
      const text = Buffer.concat(parts).toString();
      resolve({ status: response.statusCode, headers: response.headers, body: /json/.test(response.headers['content-type']) ? JSON.parse(text) : text });
    });
    call.on('error', reject);
    call.end(raw ?? (body ? JSON.stringify(body) : undefined));
  });
  return { ...made, ask, port: server.address().port, close: () => server.close() };
}

const cookieOf = (response) => response.headers['set-cookie'][0].split(';')[0];

async function arrive(w) {
  const passkey = device();
  const { challenge } = (await w.ask('/owner/challenge')).body;
  const done = await w.ask('/owner/enroll', { body: { code: w.code(), name: 'Alex', challenge, made: passkey.make(challenge), wrapped: 'w', key: w.key.toString('base64url') } });
  assert.equal(done.status, 200);
  return { passkey, done, cookie: cookieOf(done) };
}

test('the pages and health answer, with a policy that allows nothing from elsewhere', async () => {
  const w = await serve();
  for (const path of ['/', '/owner', '/style.css', '/owner.js', '/visitor.js', '/keys.js', '/graph.js', '/mark.svg', '/geist.woff2']) {
    const { status, headers } = await w.ask(path);
    assert.equal(status, 200, path);
    assert.match(headers['content-security-policy'], /default-src 'none'/);
  }
  assert.deepEqual((await w.ask('/health')).body, { ok: true });
  assert.equal((await w.ask('/nope')).status, 404);
  assert.equal((await w.ask('/../src/server.js')).status, 404);
  w.close();
});

test('everything the pages ask for is there, and nothing in them is refused by their own policy', async () => {
  const w = await serve();
  const folder = new URL('../public/', import.meta.url);
  const texts = readdirSync(folder).filter((name) => /\.(js|html|css)$/.test(name)).map((name) => [name, readFileSync(new URL(name, folder), 'utf8')]);
  for (const [name, text] of texts) {
    // What a page, a script or a stylesheet points to: href="/x", src="/x", url('/x'), from './x.js'.
    const wanted = [...text.matchAll(/(?:href="|src="|src: '|url\(')(\/[\w./-]+)|from '\.(\/[\w-]+\.js)'/g)].map((m) => m[1] ?? m[2]);
    for (const path of wanted) assert.equal((await w.ask(path)).status, 200, `${name} asks for ${path}`);
    // An inline style or script: style="", <style>, or a <script> that names no file.
    assert.doesNotMatch(text, /\sstyle="|<style|<script(?![^>]*src=)/, name);
  }
  for (const app of ['github', 'gmail', 'linkedin', 'telegram', 'x', 'slack']) assert.equal((await w.ask(`/apps/${app}.svg`)).status, 200, app);
  assert.equal((await w.ask('/owner.html')).status, 404);
  w.close();
});

test('work that takes long is answered with a ticket only its owner can use', async () => {
  let finish;
  const thinking = new Promise((resolve) => { finish = resolve; });
  const w = await serve({ jobs: new Jobs({ patienceMs: 20 }), model: () => thinking });
  const { cookie } = await arrive(w);
  const first = await w.ask('/owner/chat', { body: { text: 'Hello' }, cookie });
  assert.equal(first.status, 202);
  const path = `/owner/job?id=${first.body.job}`;
  assert.equal((await w.ask(path, { cookie })).status, 202);
  assert.equal((await w.ask(path)).status, 401);
  finish({ content: 'Good morning' });
  const done = await w.ask(path, { cookie });
  assert.equal(done.status, 200);
  assert.equal(done.body.reply, 'Good morning');
  assert.equal((await w.ask(path, { cookie })).status, 404);
  w.close();
});

test('a new recovery key opens everything the old one did, and the old one nothing', async () => {
  const w = await serve();
  const { passkey, cookie } = await arrive(w);
  const post = (path, body) => w.ask(path, { body, cookie });
  const old = w.key.toString('base64url');
  const fresh = Buffer.alloc(32, 9).toString('base64url');
  await post('/owner/learn', { subject: 'Emma', relation: 'works at', object: 'Northwind' });
  assert.equal((await w.ask('/owner/new-key', { body: { key: old, newKey: fresh, hours: 1 } })).status, 401);
  assert.equal((await post('/owner/new-key', { key: fresh, newKey: old, hours: 1 })).status, 403);
  assert.equal((await post('/owner/new-key', { key: old, newKey: fresh, hours: 0 })).status, 400);
  assert.equal((await post('/owner/new-key', { key: old, newKey: 'short', hours: 1 })).status, 400);
  assert.equal((await post('/owner/new-key', { key: old, newKey: fresh, id: passkey.id, wrapped: 'w2', hours: 1 })).status, 200);
  const state = (await w.ask('/owner/state', { cookie })).body;
  assert.equal(state.memory.unlocked, true);
  assert.equal(state.memory.facts.at(-1).object, 'Northwind');
  assert.deepEqual((await w.ask('/owner/challenge', { cookie })).body.passkeys, [{ id: passkey.id, wrapped: 'w2' }]);
  await post('/owner/lock', {});
  assert.equal((await post('/owner/unlock', { key: old, hours: 1 })).status, 403);
  assert.equal((await post('/owner/unlock', { key: fresh, hours: 1 })).status, 200);
  assert.equal((await w.ask('/owner/state', { cookie })).body.receipts.last.filter((r) => r.kind === 'changed the key').length, 1);
  w.close();
});

test('arriving, signing in again and signing out', async () => {
  const w = await serve();
  const { passkey, done, cookie } = await arrive(w);
  assert.match(done.headers['set-cookie'][0], /__Host-owner=.*Secure; HttpOnly; SameSite=Strict/);
  assert.equal((await w.ask('/owner/state', { cookie })).body.memory.unlocked, true);
  const { challenge, passkeys } = (await w.ask('/owner/challenge')).body;
  assert.deepEqual(passkeys, [{ id: passkey.id }]);
  const back = await w.ask('/owner/sign-in', { body: passkey.answer(challenge) });
  assert.deepEqual(back.body, { wrapped: 'w' });
  const again = cookieOf(back);
  assert.equal((await w.ask('/owner/state', { cookie: again })).status, 200);
  await w.ask('/owner/sign-out', { body: {}, cookie: again });
  assert.equal((await w.ask('/owner/state', { cookie: again })).status, 401);
  w.close();
});

test('every owner route asks for a session and for this site', async () => {
  const w = await serve();
  const { cookie } = await arrive(w);
  for (const path of ['unlock', 'lock', 'chat', 'approve', 'decline', 'rules', 'learn', 'forget', 'open', 'settings', 'pair', 'unpair', 'invite', 'uninvite', 'passkey', 'note-done', 'new-key', 'sign-out']) {
    assert.equal((await w.ask(`/owner/${path}`, { body: {} })).status, 401, path);
    assert.equal((await w.ask(`/owner/${path}`, { body: {}, cookie, origin: 'https://evil.test' })).status, 403, path);
    assert.equal((await w.ask(`/owner/${path}`, { body: {}, cookie, origin: null })).status, 403, path);
  }
  assert.equal((await w.ask('/owner/state')).status, 401);
  assert.equal((await w.ask('/owner/state', { cookie: '__Host-owner=x' })).status, 401);
  assert.equal((await w.ask('/owner/lock', { body: {}, cookie, host: 'evil.test', origin: 'https://evil.test' })).status, 400);
  w.close();
});

test('behind the Sprites relay, this site is the address the visitor asked for', async () => {
  const w = await serve();
  const { cookie } = await arrive(w);
  const relay = (forwarded) => ({ host: 'relay.sprites.dev', headers: forwarded === undefined ? {} : { 'X-Forwarded-Host': forwarded } });
  assert.equal((await w.ask('/owner/lock', { body: {}, cookie, ...relay(RP_ID) })).status, 200);
  assert.equal((await w.ask('/owner/lock', { body: {}, cookie, origin: 'https://evil.sprites.app', ...relay(RP_ID) })).status, 403);
  // No forwarded address, or one that is no Sprite's: there is nothing to hold the page's origin against.
  assert.equal((await w.ask('/owner/lock', { body: {}, cookie, ...relay() })).status, 400);
  assert.equal((await w.ask('/owner/lock', { body: {}, cookie, origin: 'https://evil.test', ...relay('evil.test') })).status, 400);
  // The forwarded address counts only behind the relay: asked directly, a page of another Sprite cannot name itself there.
  assert.equal((await w.ask('/owner/lock', { body: {}, cookie, origin: 'https://evil.sprites.app', headers: { 'X-Forwarded-Host': 'evil.sprites.app' } })).status, 403);
  assert.equal((await w.ask('/owner/lock', { body: {}, cookie, host: 'evil.test', headers: { 'X-Forwarded-Host': RP_ID } })).status, 400);
  w.close();
});

test('a stranger is counted by the address the front door names, not by one they send', async () => {
  const w = await serve({ model: () => ({ content: 'Hello.' }) });
  const { cookie } = await arrive(w);
  await w.ask('/owner/settings', { body: { door: true }, cookie });
  // The same visitor every time, claiming a new address of their own in the header a visitor can write.
  const visitor = (claimed) => ({ 'Sprite-Client-IP': '198.51.100.7', 'X-Forwarded-For': `203.0.113.${claimed}, 198.51.100.7` });
  for (let i = 0; i < 12; i += 1) assert.equal((await w.ask('/ask', { body: { text: 'hi' }, headers: visitor(i) })).status, 200, String(i));
  assert.equal((await w.ask('/ask', { body: { text: 'hi' }, headers: visitor(99) })).status, 429);
  assert.equal((await w.ask('/ask', { body: { text: 'hi' }, headers: { 'Sprite-Client-IP': '198.51.100.8' } })).status, 200);
  w.close();
});

test('odd bodies are refused', async () => {
  const w = await serve();
  const { cookie } = await arrive(w);
  const bad = async (options) => (await w.ask('/owner/settings', { method: 'POST', cookie, ...options })).status;
  assert.equal(await bad({ raw: '{', }), 400);
  assert.equal(await bad({ raw: '[]' }), 400);
  assert.equal(await bad({ raw: 'a=1', type: 'application/x-www-form-urlencoded' }), 415);
  assert.equal(await bad({ raw: JSON.stringify({ about: 'x'.repeat(70_000) }) }), 413);
  for (const body of [{ telegramChat: { id: 1 } }, { repos: ['../x'] }, { repos: 'a/b' }, { askOn: 'fax' }, { __proto__x: 1 }]) assert.equal(await bad({ raw: JSON.stringify(body) }), 400, JSON.stringify(body));
  assert.equal((await w.ask('/owner/rules', { body: { rules: [{ action: 'Bad', effect: 'allow' }] }, cookie })).status, 400);
  assert.equal((await w.ask('/owner/unlock', { body: { key: 'short', hours: 1 }, cookie })).status, 400);
  assert.equal((await w.ask('/owner/unlock', { body: { key: 'A'.repeat(43), hours: 1 }, cookie })).status, 403);
  w.close();
});

test('locked means the facts are not sent, and changes to them are refused', async () => {
  const w = await serve();
  const { cookie } = await arrive(w);
  await w.ask('/owner/learn', { body: { subject: 'Emma', relation: 'works at', object: 'Northwind' }, cookie });
  assert.equal((await w.ask('/owner/state', { cookie })).body.memory.facts.length, 1);
  await w.ask('/owner/lock', { body: {}, cookie });
  const { memory } = (await w.ask('/owner/state', { cookie })).body;
  assert.deepEqual(memory, { unlocked: false, until: null, facts: null });
  assert.equal((await w.ask('/owner/learn', { body: { subject: 'a', relation: 'b', object: 'c' }, cookie })).status, 423);
  await w.ask('/owner/unlock', { body: { key: w.key.toString('base64url'), hours: 1 }, cookie });
  assert.equal((await w.ask('/owner/state', { cookie })).body.memory.facts.length, 1);
  w.close();
});

test('the door is closed until the owner opens it, and then limited', async () => {
  const w = await serve({ model: () => ({ content: 'Hello.' }) });
  const { cookie } = await arrive(w);
  assert.equal((await w.ask('/ask', { body: { text: 'hi' } })).status, 403);
  await w.ask('/owner/settings', { body: { door: true }, cookie });
  const { status, body } = await w.ask('/ask', { body: { text: 'hi' } });
  assert.equal(status, 200);
  assert.equal(body.messages.at(-1).text, 'Hello.');
  assert.equal((await w.ask('/owner/state', { cookie })).body.week.answered, 1);
  assert.deepEqual((await w.ask(`/thread?id=${body.thread}`)).body.messages, body.messages);
  for (let i = 0; i < 11; i += 1) await w.ask('/ask', { body: { text: 'hi' } });
  assert.equal((await w.ask('/ask', { body: { text: 'hi' } })).status, 429);
  w.close();
});

test('a fault of ours tells a stranger nothing', async () => {
  const w = await serve({ model: () => { throw new Error('conn_1 refused'); } });
  await arrive(w);
  w.agent.config.set({ door: true });
  const { status, body } = await w.ask('/ask', { body: { text: 'hi' } });
  assert.equal(status, 502);
  assert.ok(!JSON.stringify(body).includes('conn_1'));
  w.close();
});

test('a profile is read and kept by the owner only, and what is kept is checked', async () => {
  const w = await serve({ github: (path) => (path === '/users/alex' ? { name: 'Alex Morgan' } : []) });
  const { cookie } = await arrive(w);
  assert.equal((await w.ask('/owner/read-profile', { body: { kind: 'github', value: 'alex' } })).status, 401);
  const found = await w.ask('/owner/read-profile', { body: { kind: 'github', value: 'github.com/alex' }, cookie });
  assert.deepEqual(found.body, { from: 'github.com/alex', facts: [{ subject: 'owner', relation: 'is called', object: 'Alex Morgan' }], habits: [], note: null, leftOut: 0 });
  for (const body of [{ kind: 'github', value: 'https://evil.test/alex' }, { kind: 'page', value: 'https://127.0.0.1/' }, { kind: 'x', value: 'alex' }, { kind: 'toString', value: 'alex' }]) assert.equal((await w.ask('/owner/read-profile', { body, cookie })).status, 400, JSON.stringify(body));
  for (const body of [{ from: 'x', facts: 'all', habits: [] }, { from: 'x', facts: [{ subject: 'a' }], habits: [] }, { from: 'x', facts: [null], habits: [] }, { from: '', facts: [], habits: [] }, { from: 'x', facts: [], habits: [5] }]) assert.equal((await w.ask('/owner/keep-profile', { body, cookie })).status, 400, JSON.stringify(body));
  assert.deepEqual((await w.ask('/owner/keep-profile', { body: found.body, cookie })).body, { kept: 1 });
  assert.equal((await w.ask('/owner/state', { cookie })).body.memory.facts[0].from, 'github.com/alex');
  w.close();
});

test('a path that is not one is answered, and the server lives on', async () => {
  const w = await serve();
  const answer = (line) => new Promise((resolve, reject) => {
    const socket = connect(w.port, '127.0.0.1', () => socket.write(`${line}\r\nHost: ${RP_ID}\r\nConnection: close\r\n\r\n`));
    let text = '';
    socket.on('data', (part) => { text += part; });
    socket.on('end', () => resolve(text.split('\r\n')[0]));
    socket.on('error', reject);
  });
  for (const line of ['GET // HTTP/1.1', 'GET //[ HTTP/1.1', 'GET http://[ HTTP/1.1', 'OPTIONS * HTTP/1.1', 'GET /%%% HTTP/1.1']) assert.match(await answer(line), /^HTTP\/1\.1 (200|400|404) /, line);
  assert.equal((await w.ask('/health')).status, 200);
  w.close();
});

test('a connected agent asks through the MCP door with its key, and only with it', async () => {
  const seen = [];
  const w = await serve({ model: (body) => { seen.push(body); return { content: 'She ships on Fridays.' }; } });
  const { cookie } = await arrive(w);
  await w.ask('/owner/learn', { body: { subject: 'owner', relation: 'lives at', object: '12 Hidden Lane' }, cookie });
  const call = (message, { key, origin = null } = {}) => w.ask('/mcp', { body: message, origin, headers: key ? { Authorization: `Bearer ${key}` } : {} });
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } };

  const refused = await call(init);
  assert.equal(refused.status, 401);
  assert.equal(refused.headers['www-authenticate'], 'Bearer');
  const made = (await w.ask('/owner/connect-agent', { body: { name: 'Cursor' }, cookie })).body;
  assert.match(made.key, /^pdr_/);
  const { helpers } = (await w.ask('/owner/state', { cookie })).body;
  assert.deepEqual(helpers.map((h) => h.name), ['Cursor']);
  assert.ok(!JSON.stringify(helpers).includes(made.key), 'the key is shown once and never again');
  assert.equal((await w.ask('/owner/connect-agent', { body: { name: 'Cursor' }, cookie })).status, 400);

  assert.equal((await call(init, { key: 'pdr_wrong' })).status, 401);
  assert.equal((await call(init, { key: made.key, origin: 'https://evil.example' })).status, 403);
  assert.equal((await w.ask('/mcp', { headers: { Authorization: `Bearer ${made.key}` } })).status, 405);
  assert.equal((await call(init, { key: made.key })).body.result.protocolVersion, '2025-06-18');
  assert.equal((await call({ jsonrpc: '2.0', method: 'notifications/initialized' }, { key: made.key })).status, 202);

  const answered = (await call({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ask_replica', arguments: { question: 'When does she ship?' } } }, { key: made.key })).body;
  assert.equal(answered.result.content[0].text, 'She ships on Fridays.');
  assert.ok(!JSON.stringify(seen.at(-1)).includes('Hidden Lane'), 'what the memory holds besides habits stays out');
  assert.ok((await w.ask('/owner/state', { cookie })).body.receipts.last.some((r) => r.kind === 'agent asked' && r.detail.name === 'Cursor'));

  await w.ask('/owner/disconnect-agent', { body: { id: made.id }, cookie });
  assert.equal((await call(init, { key: made.key })).status, 401);
  w.close();
});

test('a fact an agent proposes waits for the owner, and their yes keeps it', async () => {
  const w = await serve();
  const { cookie } = await arrive(w);
  const { key } = (await w.ask('/owner/connect-agent', { body: { name: 'Codex' }, cookie })).body;
  const proposed = (await w.ask('/mcp', { origin: null, headers: { Authorization: `Bearer ${key}` }, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'propose_fact', arguments: { subject: 'owner', relation: 'prefers', object: 'pnpm over npm' } } } })).body;
  assert.equal(proposed.result.isError, false);
  assert.match(proposed.result.content[0].text, /waits/);
  const [held] = (await w.ask('/owner/state', { cookie })).body.held;
  assert.equal(held.actor, 'agent:Codex');
  assert.equal(held.action, 'memory.keep');
  assert.equal(held.what, 'Keep "prefers pnpm over npm" about you');
  const receipt = (await w.ask('/owner/state', { cookie })).body.receipts.last.find((r) => r.kind === 'held');
  assert.ok(!JSON.stringify(receipt).includes('pnpm'), 'the fact stays out of the receipts kept for good');
  const done = await w.ask('/owner/approve', { body: { id: held.id }, cookie });
  const result = done.status === 202 ? (await w.ask(`/owner/job?id=${done.body.job}`, { cookie })).body : done.body;
  assert.equal(result.state, 'done');
  const { facts } = (await w.ask('/owner/state', { cookie })).body.memory;
  assert.ok(facts.some((f) => f.object === 'pnpm over npm' && f.from === 'agent:Codex'));
  w.close();
});

test('the owner\'s time zone is kept only if it is one, and their own pages ask another replica at once', async () => {
  const fetchImpl = async () => Response.json({ state: 'done', messages: [{ from: 'them', text: 'q' }, { from: 'replica', text: 'Noor works on Burdock.' }] });
  const w = await serve({ fetchImpl });
  const { cookie } = await arrive(w);
  assert.equal((await w.ask('/owner/settings', { body: { timeZone: 'Europe/Paris' }, cookie })).status, 200);
  assert.equal((await w.ask('/owner/settings', { body: { timeZone: 'Mars/Base' }, cookie })).status, 400);
  assert.equal(w.agent.config.get().timeZone, 'Europe/Paris');

  await w.ask('/owner/settings', { body: { peers: ['https://noor.sprites.app'] }, cookie });
  const asked = await w.ask('/owner/ask-replica', { body: { to: 'https://noor.sprites.app', question: 'What do you work on?' }, cookie });
  const answer = asked.status === 202 ? (await w.ask(`/owner/job?id=${asked.body.job}`, { cookie })).body : asked.body;
  assert.equal(answer.reply, 'Noor works on Burdock.');
  assert.equal((await w.ask('/owner/state', { cookie })).body.held.length, 0, 'the owner is not asked for their own click');
  assert.equal((await w.ask('/owner/state', { cookie })).body.week.answered, 0, 'asking another replica is not answering someone');

  w.agent.gate.setRules([{ action: 'replica.ask', effect: 'deny' }]);
  const denied = await w.ask('/owner/ask-replica', { body: { to: 'https://noor.sprites.app', question: 'Again?' }, cookie });
  const refusal = denied.status === 202 ? await w.ask(`/owner/job?id=${denied.body.job}`, { cookie }) : denied;
  assert.equal(refusal.status, 400);
  w.close();
});

test('example faces are served as pictures', async () => {
  const w = await serve();
  const face = await w.ask('/people/noor-haddad.svg');
  assert.equal(face.status, 200);
  assert.match(face.headers['content-type'], /^image\/svg\+xml/);
  w.close();
});

test('an agent proposes a few facts at a time, and a yes waits until the memory is open', async () => {
  const w = await serve();
  const { cookie } = await arrive(w);
  const helper = w.agent.helperWith(w.agent.connectHelper('Codex').key);
  const fact = (n) => ({ subject: 'owner', relation: 'uses', object: `tool ${n}` });
  assert.match(await w.agent.helperProposes(helper, fact(1)), /waits/);
  assert.match(await w.agent.helperProposes(helper, fact(1)), /already waits/);
  for (let n = 2; n <= 5; n += 1) await w.agent.helperProposes(helper, fact(n));
  await assert.rejects(w.agent.helperProposes(helper, fact(6)), /already wait/);
  w.agent.gate.setRules([{ action: '*', effect: 'allow' }]);
  const [first] = (await w.ask('/owner/state', { cookie })).body.held;
  assert.equal(first.action, 'memory.keep', 'an allow-everything rule still leaves it to the owner');
  await w.ask('/owner/lock', { body: {}, cookie });
  const refused = await w.ask('/owner/approve', { body: { id: first.id }, cookie });
  const answer = refused.status === 202 ? await w.ask(`/owner/job?id=${refused.body.job}`, { cookie }) : refused;
  assert.equal(answer.status, 400);
  assert.ok((await w.ask('/owner/state', { cookie })).body.held.some((r) => r.id === first.id), 'still waiting');
  w.close();
});

test('another replica learns which times suit only through an open door and a rule, and never why', async () => {
  const w = await serve();
  const { cookie } = await arrive(w);
  // The clock stands at Wednesday 25 November 2026, 10:00 UTC, and the owner takes meetings on weekdays from 09:00 to
  // 17:00: of these three times on Thursday only the middle one is inside those hours.
  const slots = ['2026-11-26T08:00:00.000Z', '2026-11-26T11:00:00.000Z', '2026-11-26T17:00:00.000Z'];
  const body = { from: 'Lena', about: 'the December issue', minutes: 30, slots };
  assert.equal((await w.ask('/meet', { body })).status, 403);
  await w.ask('/owner/settings', { body: { door: true }, cookie });
  // No rule lets it answer alone, and an answer held for the owner would reach nobody: nothing is said or kept.
  assert.deepEqual((await w.ask('/meet', { body })).body, { state: 'closed' });
  assert.equal(w.agent.gate.held().length, 0);
  w.agent.gate.setRules([{ action: 'meeting.answer', effect: 'allow', perDay: 50 }]);
  assert.deepEqual((await w.ask('/meet', { body })).body, { state: 'done', slots: ['2026-11-26T11:00:00.000Z'] });
  assert.equal((await w.ask('/meet', { body, origin: 'https://elsewhere.example' })).status, 403);
  for (const odd of [{ ...body, slots: 'tomorrow' }, { ...body, slots: ['2026-11-26 11:00'] }, { ...body, minutes: 7 }, { ...body, slots: Array(31).fill(slots[1]) }, { about: 'x' }]) {
    assert.equal((await w.ask('/meet', { body: odd })).status, 400, JSON.stringify(odd).slice(0, 80));
  }

  // The time the other owner took waits for this owner's yes, once however often it is sent.
  const picked = { ...body, slots: [], pick: slots[1] };
  assert.deepEqual((await w.ask('/meet', { body: picked })).body, { state: 'held' });
  assert.deepEqual((await w.ask('/meet', { body: picked })).body, { state: 'held' });
  assert.deepEqual((await w.ask('/meet', { body: { ...picked, pick: slots[0] } })).body, { state: 'refused' });
  const waiting = (await w.ask('/owner/state', { cookie })).body.held;
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].about, 'A replica that says it speaks for Lena asks for this time');
  const { state } = (await w.ask('/owner/approve', { body: { id: waiting[0].id }, cookie })).body;
  assert.equal(state, 'done');
  assert.deepEqual((await w.ask('/owner/state', { cookie })).body.meetings.map((m) => [m.start, m.minutes, m.with]), [[slots[1], 30, 'Lena']]);
  // Once set, that time is no longer free for anyone else who asks.
  assert.deepEqual((await w.ask('/meet', { body })).body, { state: 'done', slots: [] });

  // Counted like a stranger's questions, a few a minute from one address.
  let last;
  for (let i = 0; i < 12; i += 1) last = await w.ask('/meet', { body });
  assert.equal(last.status, 429);
  w.close();
});

test('switching on a lookup from the page allows it when asked, and an odd account id is refused', async () => {
  const w = await serve();
  const { cookie } = await arrive(w);
  const ruleFor = (action) => w.agent.gate.rules.find((r) => r.action === action);
  assert.equal(ruleFor('notion.find'), undefined);
  assert.equal((await w.ask('/owner/settings', { body: { lookInNotion: true }, cookie })).status, 200);
  assert.deepEqual(ruleFor('notion.find'), { action: 'notion.find', effect: 'allow', perDay: 30 });
  assert.equal((await w.ask('/owner/settings', { body: { driveAccount: 'my drive' }, cookie })).status, 400);
  assert.equal(ruleFor('drive.find'), undefined);
  assert.equal((await w.ask('/owner/settings', { body: { driveAccount: 'ca_drive123456' }, cookie })).status, 200);
  assert.deepEqual(ruleFor('drive.find'), { action: 'drive.find', effect: 'allow', perDay: 30 });
  assert.equal((await w.ask('/owner/settings', { body: { driveAccount: '', lookInNotion: false }, cookie })).status, 200);
  assert.deepEqual([w.agent.config.get().driveAccount, w.agent.config.get().lookInNotion], ['', false]);
  w.close();
});
