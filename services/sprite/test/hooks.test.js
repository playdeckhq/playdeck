import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { GitHubHook } from '../src/hooks.js';
import { Log } from '../src/log.js';
import { Receipts } from '../src/receipts.js';
import { makeServer } from '../src/server.js';
import { SleepDiary } from '../src/sleep.js';
import { Watch } from '../src/watch.js';
import { ORIGIN, RP_ID, world } from './helpers.js';

const HOUR_MS = 60 * 60 * 1000;
const sign = (secret, body) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
const issueEvent = ({ number = 41, repo = 'acme/site', action = 'opened' } = {}) => ({ action, issue: { number, title: 'It breaks' }, repository: { full_name: repo }, sender: { login: 'emma' } });
const ping = (repo = 'acme/site') => ({ zen: 'Keep it logically awesome.', hook_id: 1, repository: { full_name: repo } });
const later = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function until(isDone, what) {
  for (let i = 0; i < 100; i += 1) {
    if (isDone()) return;
    await later(10);
  }
  assert.fail(`never: ${what}`);
}

async function serve(setup = {}) {
  const made = world(setup);
  const server = makeServer(made.agent).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const ask = (path, { body, method = body ? 'POST' : 'GET', headers = {}, raw } = {}) => new Promise((resolve, reject) => {
    const call = request({ port: server.address().port, path, method, headers: { Host: RP_ID, ...headers } }, async (response) => {
      const parts = [];
      for await (const part of response) parts.push(part);
      const text = Buffer.concat(parts).toString();
      resolve({ status: response.statusCode, body: /json/.test(response.headers['content-type']) ? JSON.parse(text) : text });
    });
    call.on('error', reject);
    if (Array.isArray(raw)) raw.forEach((part) => call.write(part));
    call.end(Array.isArray(raw) ? undefined : raw ?? (body ? JSON.stringify(body) : undefined));
  });
  const { token } = made.enroll();
  const cookie = `__Host-owner=${token}`;
  const owner = (path, body) => ask(path, { body, headers: { Cookie: cookie, ...(body && { 'Content-Type': 'application/json', Origin: ORIGIN }) } });
  // What GitHub sends: the event's name, the body as JSON, and the body signed with the secret.
  const github = (event, payload, { secret, signature, type = 'application/json' } = {}) => {
    const raw = JSON.stringify(payload);
    return ask('/hooks/github', { method: 'POST', raw, headers: { 'Content-Type': type, 'X-GitHub-Event': event, 'X-GitHub-Delivery': 'd1', ...(secret && { 'X-Hub-Signature-256': signature ?? sign(secret, raw) }) } });
  };
  const wakes = () => made.agent.receipts.log.records.filter((r) => r.kind === 'woke for');
  return { ...made, ask, owner, github, wakes, cookie, close: () => server.close() };
}

test('a call signed with the secret wakes the watch at once and leaves a receipt of how long it slept', async () => {
  const w = await serve({
    model: () => ({ content: '{"reply":"Which version are you on?","why":""}' }),
    github: (path) => (path === '/user' ? { login: 'alex' } : path.includes('/issues?') ? [{ number: 41, title: 'It breaks', body: 'It breaks on restart', user: { login: 'emma', type: 'User' }, comments: 0, created_at: '2026-11-25T09:59:00Z', updated_at: '2026-11-25T09:59:00Z' }] : []),
  });
  w.agent.config.set({ watching: true, watchingSince: '2026-11-25T09:00:00Z' });
  w.agent.sleep.beat(new Date(w.clock.at.getTime() - 3 * HOUR_MS));
  const { secret } = (await w.owner('/owner/hook-secret', {})).body;

  const answered = await w.github('issues', issueEvent(), { secret });
  assert.equal(answered.status, 202);
  await until(() => w.agent.gate.held().some((r) => r.state === 'waiting'), 'a draft waits for the owner');
  const [wake] = w.wakes();
  assert.deepEqual(wake.detail, { repo: 'acme/site', event: 'issues', number: 41, asleepFor: 3 * 60 * 60 });
  assert.equal(w.agent.gate.held()[0].params.body, 'Which version are you on?');
  assert.deepEqual((await w.owner('/owner/state')).body.hook.wakes.map((r) => r.number), [41]);

  // Already awake now: the next call says so instead of counting the same sleep again.
  assert.equal((await w.github('issue_comment', { ...issueEvent({ action: 'created' }), comment: { id: 7 } }, { secret })).status, 202);
  await until(() => w.wakes().length === 2, 'a second receipt');
  assert.equal(w.wakes()[1].detail.asleepFor, 0);
  w.close();
});

test('a missing or wrong signature is refused, and nothing is read or written', async () => {
  const w = await serve();
  w.agent.config.set({ watching: true });
  const { secret } = (await w.owner('/owner/hook-secret', {})).body;
  const before = w.calls.length;
  for (const options of [{}, { secret: 'not the secret' }, { secret, signature: 'sha256=abc' }, { secret, signature: sign(secret, 'another body') }, { secret, signature: sign(secret, JSON.stringify(issueEvent())).replace('sha256', 'sha1') }]) {
    const { status, body } = await w.github('issues', issueEvent(), options);
    assert.equal(status, 401, JSON.stringify(options));
    assert.match(body.error, /signature/);
  }
  assert.equal((await w.ask('/hooks/github')).status, 405);
  await later(30);
  assert.equal(w.calls.length, before);
  assert.equal(w.wakes().length, 0);
  w.close();
});

test('other repositories, events and actions are answered with no work, and so is a replica that is not watching', async () => {
  const w = await serve();
  const { secret } = (await w.owner('/owner/hook-secret', {})).body;
  const before = w.calls.length;
  const quiet = async (event, payload, why) => {
    const { status, body } = await w.github(event, payload, { secret });
    assert.equal(status, 202, why);
    assert.match(body.ignored, why);
  };
  await quiet('issues', issueEvent(), /watching is off/);
  w.agent.config.set({ watching: true });
  await quiet('issues', issueEvent({ repo: 'evil/site' }), /evil\/site is not one/);
  await quiet('issues', { action: 'opened', issue: { number: 1 } }, /that is not one/);
  await quiet('push', { ref: 'refs/heads/main', repository: { full_name: 'acme/site' } }, /no push events/);
  await quiet('issues', issueEvent({ action: 'labeled' }), /nothing new/);
  await quiet('issue_comment', issueEvent({ action: 'deleted' }), /nothing new/);
  assert.equal((await w.github('issues', issueEvent(), { secret, type: 'application/x-www-form-urlencoded' })).status, 415);
  await later(30);
  assert.equal(w.calls.length, before);
  assert.equal(w.wakes().length, 0);
  w.close();
});

test('GitHub\'s ping is answered, and the name is matched however it is spelled', async () => {
  const w = await serve();
  const { secret } = (await w.owner('/owner/hook-secret', {})).body;
  const answered = await w.github('ping', ping('Acme/Site'), { secret });
  assert.equal(answered.status, 200);
  assert.deepEqual(answered.body, { ok: true });
  assert.deepEqual(w.wakes()[0].detail, { repo: 'acme/site', event: 'ping', number: null, asleepFor: 0 });
  assert.equal(w.calls.length, 0, 'a ping reads nothing');
  assert.equal((await w.github('ping', ping('someone/else'), { secret })).status, 202);
  w.close();
});

test('no more than twenty calls a minute are taken', async () => {
  const w = await serve();
  const { secret } = (await w.owner('/owner/hook-secret', {})).body;
  for (let i = 0; i < 20; i += 1) assert.equal((await w.github('ping', ping(), { secret })).status, 200, `call ${i + 1}`);
  const refused = await w.github('ping', ping(), { secret });
  assert.equal(refused.status, 429);
  assert.equal(w.wakes().length, 20);
  w.clock.at = new Date(w.clock.at.getTime() + 61_000);
  assert.equal((await w.github('ping', ping(), { secret })).status, 200);
  w.close();
});

test('the secret is shown once, kept for this machine alone, and a new one retires the old', async () => {
  const w = await serve();
  assert.deepEqual((await w.owner('/owner/hook')).body, { on: false, since: null, wakes: [], url: `${ORIGIN}/hooks/github` });
  const { secret } = (await w.owner('/owner/hook-secret', {})).body;
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.equal(statSync(join(w.dir, 'github-hook.json')).mode & 0o777, 0o600);
  const status = (await w.owner('/owner/hook')).body;
  assert.equal(status.on, true);
  assert.equal(status.since, w.clock.at.toISOString());
  const state = JSON.stringify((await w.owner('/owner/state')).body);
  for (const seen of [JSON.stringify(status), state, JSON.stringify(w.agent.receipts.log.records)]) assert.ok(!seen.includes(secret), 'never sent or written down again');
  assert.equal(JSON.parse(state).hook.on, true);

  const fresh = (await w.owner('/owner/hook-secret', {})).body.secret;
  assert.notEqual(fresh, secret);
  assert.equal((await w.github('ping', ping(), { secret })).status, 401);
  assert.equal((await w.github('ping', ping(), { secret: fresh })).status, 200);
  w.close();
});

test('turned off, it refuses every call, and only the signed-in owner turns it on or off', async () => {
  const w = await serve();
  assert.equal((await w.github('ping', ping(), { secret: 'anything' })).status, 403, 'never set up');
  for (const path of ['/owner/hook-secret', '/owner/hook-off']) {
    assert.equal((await w.ask(path, { body: {}, headers: { 'Content-Type': 'application/json', Origin: ORIGIN } })).status, 401, path);
    assert.equal((await w.ask(path, { body: {}, headers: { 'Content-Type': 'application/json', Origin: 'https://evil.test', Cookie: w.cookie } })).status, 403, path);
  }
  assert.equal((await w.ask('/owner/hook')).status, 401);
  const { secret } = (await w.owner('/owner/hook-secret', {})).body;
  assert.equal((await w.github('ping', ping(), { secret })).status, 200);
  assert.equal((await w.owner('/owner/hook-off', {})).status, 200);
  assert.equal(existsSync(join(w.dir, 'github-hook.json')), false);
  const refused = await w.github('ping', ping(), { secret });
  assert.equal(refused.status, 403);
  assert.match(refused.body.error, /turned off/);
  assert.equal((await w.owner('/owner/state')).body.hook.on, false);
  assert.deepEqual(w.agent.receipts.log.records.slice(-3).map((r) => r.kind), ['hook secret made', 'woke for', 'hook off']);
  w.close();
});

test('a body over a megabyte is refused, told by its length or not', async () => {
  const w = await serve();
  const { secret } = (await w.owner('/owner/hook-secret', {})).body;
  const big = JSON.stringify({ ...ping(), padding: 'x'.repeat(1024 * 1024) });
  const headers = { 'Content-Type': 'application/json', 'X-GitHub-Event': 'ping', 'X-Hub-Signature-256': sign(secret, big) };
  assert.equal((await w.ask('/hooks/github', { method: 'POST', raw: big, headers })).status, 413);
  assert.equal((await w.ask('/hooks/github', { method: 'POST', raw: [big.slice(0, 600_000), big.slice(600_000)], headers: { ...headers, 'Transfer-Encoding': 'chunked' } })).status, 413);
  assert.equal(w.wakes().length, 0);
  w.close();
});

/* ---------- the parts underneath, alone ---------- */

function parts({ watching = true, call = async () => 200, watch } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hook-test-'));
  const clock = { at: new Date('2026-11-27T10:00:00Z') };
  const now = () => clock.at;
  const receipts = new Receipts(new Log(join(dir, 'receipts.jsonl')), { now });
  const sleep = new SleepDiary({ log: new Log(join(dir, 'sleep.jsonl')), started: clock.at });
  const hook = new GitHubHook({ path: join(dir, 'hook.json'), watch, sleep, receipts, config: { get: () => ({ repos: ['acme/site'], watching }) }, now, call });
  const { secret } = hook.make();
  const deliver = (payload, event = 'issues') => {
    const raw = JSON.stringify(payload);
    return hook.deliver(Object.assign(Readable.from([Buffer.from(raw)]), { headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-hub-signature-256': sign(secret, raw) } }));
  };
  return { clock, sleep, hook, deliver, receipts };
}

test('it holds the Sprite awake while it looks, and lets go once the last look is done', async () => {
  const held = [];
  let finish;
  const looking = new Promise((resolve) => { finish = resolve; });
  const { deliver } = parts({ call: async (method, path) => { held.push(`${method} ${path}`); return 200; }, watch: { tick: () => looking } });
  const first = (await deliver(issueEvent())).work();
  const second = (await deliver(issueEvent({ number: 42 }))).work();
  await later(5);
  assert.deepEqual(held, ['PUT /v1/tasks/github-hook', 'PUT /v1/tasks/github-hook']);
  finish();
  await Promise.all([first, second]);
  assert.deepEqual(held.slice(2), ['DELETE /v1/tasks/github-hook']);
});

test('off a Sprite there is nothing to hold, and the look still runs', async () => {
  let looked = 0;
  const notHere = async () => { throw Object.assign(new Error('connect ENOENT /.sprite/api.sock'), { code: 'ENOENT' }); };
  const { deliver } = parts({ call: notHere, watch: { tick: async () => { looked += 1; } } });
  await (await deliver(issueEvent())).work();
  assert.equal(looked, 1);
});

test('a sleep is counted once, by the first call after it, even when a tick beat first', async () => {
  const { clock, sleep, deliver, receipts } = parts({ watch: { tick: async () => {} } });
  sleep.beat(clock.at);
  clock.at = new Date(clock.at.getTime() + 5 * HOUR_MS);
  // The timer thawed with the machine and beat a moment before GitHub's call was read.
  sleep.beat(clock.at);
  clock.at = new Date(clock.at.getTime() + 2000);
  await deliver(issueEvent());
  clock.at = new Date(clock.at.getTime() + 10_000);
  await deliver(issueEvent({ number: 42 }));
  assert.deepEqual(receipts.log.records.filter((r) => r.kind === 'woke for').map((r) => r.detail.asleepFor), [5 * 60 * 60, 0]);
});

test('calls during a look ask for one more look, not one each', async () => {
  const reads = [];
  let release;
  const github = {
    me: async () => ({ login: 'alex' }),
    issues: async (repo) => {
      reads.push(repo);
      if (reads.length === 1) await new Promise((resolve) => { release = resolve; });
      return [];
    },
  };
  const watch = new Watch({ github, replica: null, config: { get: () => ({ repos: ['acme/site'], watching: true, watchingSince: '2026-11-25T00:00:00Z' }) }, seen: { records: [] } });
  const first = watch.tick();
  await later(5);
  const during = [watch.tick(), watch.tick(), watch.tick()];
  assert.ok(during.every((round) => round === first), 'they wait for the look under way');
  release();
  await first;
  assert.equal(reads.length, 2);
  await watch.tick();
  assert.equal(reads.length, 3, 'after it ends a call starts a look of its own');
});
