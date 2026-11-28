import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Gate } from '../src/gate.js';
import { Graph } from '../src/graph.js';
import { Log } from '../src/log.js';
import { Receipts } from '../src/receipts.js';
import { LockedError, SealedLog, WrongKeyError } from '../src/sealed.js';

const HOUR = 60 * 60 * 1000;

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'sealed-test-'));
  const clock = { at: new Date('2026-11-25T10:00:00Z') };
  const path = join(dir, 'memory');
  const make = () => new SealedLog(path, { now: () => clock.at });
  const owner = randomBytes(32);
  const log = make();
  log.enroll(owner);
  log.unlock(owner, { forMs: HOUR });
  return { dir, clock, path, make, owner, log };
}
const lines = (dir) => join(dir, readdirSync(dir).find((file) => file.endsWith('.jsonl')));
const allText = (dir) => readdirSync(dir).map((file) => readFileSync(join(dir, file), 'utf8')).join('\n');

test('what is kept comes back for the owner after a restart, and not before', () => {
  const { make, owner, log } = world();
  log.append({ a: 'é' });
  log.append({ b: 2 });
  const next = make();
  assert.equal(next.unlocked, false);
  assert.throws(() => next.records, LockedError);
  assert.throws(() => next.append({}), LockedError);
  assert.throws(() => next.rewrite([]), LockedError);
  next.unlock(owner, { forMs: HOUR });
  assert.deepEqual(next.records, [{ a: 'é' }, { b: 2 }]);
});

test('nothing readable and no key is on the disk', () => {
  const { dir, owner, log } = world();
  log.append({ secret: 'the pilot price' });
  const text = allText(dir);
  assert.ok(!text.includes('pilot'));
  assert.ok(!text.includes(owner.toString('hex')) && !text.includes(owner.toString('base64')));
});

test('another key opens nothing and does not disturb an open memory', () => {
  const { log, make } = world();
  log.append({ a: 1 });
  assert.throws(() => make().unlock(randomBytes(32), { forMs: HOUR }), WrongKeyError);
  assert.throws(() => log.unlock(randomBytes(32), { forMs: HOUR }), WrongKeyError);
  assert.deepEqual(log.records, [{ a: 1 }]);
});

test('a typed password is not a key', () => {
  const { make } = world();
  for (const key of ['correct horse battery', Buffer.from('short'), randomBytes(31), undefined]) {
    assert.throws(() => make().unlock(key, { forMs: HOUR }), TypeError);
  }
});

test('nobody can enroll over an owner, or over lines whose head is gone', () => {
  const { dir, log, make } = world();
  log.append({ a: 1 });
  assert.throws(() => make().enroll(randomBytes(32)), /already has an owner/);
  rmSync(join(dir, 'memory.head'));
  assert.throws(() => make().enroll(randomBytes(32)), /without its head/);
});

test('the time the owner gave runs out by itself', () => {
  const { clock, log, owner } = world();
  assert.equal(log.unlockedUntil, '2026-11-25T11:00:00.000Z');
  clock.at = new Date('2026-11-25T10:59:59Z');
  assert.equal(log.unlocked, true);
  clock.at = new Date('2026-11-25T11:00:00Z');
  assert.throws(() => log.records, LockedError);
  assert.equal(log.unlockedUntil, null);
  for (const forMs of [0, -1, undefined, NaN]) assert.throws(() => log.unlock(owner, { forMs }), TypeError);
});

test('the key is dropped on time even when nobody asks for anything', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sealed-test-'));
  const owner = randomBytes(32);
  const log = new SealedLog(join(dir, 'memory'));
  log.enroll(owner);
  log.unlock(owner, { forMs: 20 });
  let locked = false;
  const lock = log.lock.bind(log);
  log.lock = () => { locked = true; lock(); };
  await new Promise((resolve) => { setTimeout(resolve, 60); });
  assert.equal(locked, true);
});

test('a changed, moved or foreign line is refused', () => {
  const { dir, log, make, owner } = world();
  log.append({ a: 1 });
  log.append({ b: 2 });
  const file = lines(dir);
  const good = readFileSync(file, 'utf8');
  const [first, second] = good.trim().split('\n');
  for (const bad of [`${second}\n${first}\n`, `${first}\n${first}\n`, good.replace(/"s":"(.)/, (_, c) => `"s":"${c === 'A' ? 'B' : 'A'}`), `{"s":"AAAA"}\n`]) {
    writeFileSync(file, bad);
    assert.throws(() => make().unlock(owner, { forMs: HOUR }), /changed or is damaged/);
  }
  writeFileSync(file, good);
  make().unlock(owner, { forMs: HOUR });
});

test('a last line cut off by a stop is dropped and the next one fits', () => {
  const { dir, log, make, owner } = world();
  log.append({ a: 1 });
  appendFileSync(lines(dir), '{"s":"AAA');
  const next = make();
  next.unlock(owner, { forMs: HOUR });
  next.append({ b: 2 });
  const last = make();
  last.unlock(owner, { forMs: HOUR });
  assert.deepEqual(last.records, [{ a: 1 }, { b: 2 }]);
});

test('forgotten words cannot be read again, even from a copy of the old lines', () => {
  const { dir, log, make, owner } = world();
  log.append({ keep: 1 });
  log.append({ forget: 2 });
  const old = lines(dir);
  const copy = join(dir, 'copy-of-old-lines');
  copyFileSync(old, copy);
  log.rewrite([{ keep: 1 }]);
  assert.equal(existsSync(old), false);
  log.append({ later: 3 });
  const next = make();
  next.unlock(owner, { forMs: HOUR });
  assert.deepEqual(next.records, [{ keep: 1 }, { later: 3 }]);
  copyFileSync(copy, lines(dir));
  assert.throws(() => make().unlock(owner, { forMs: HOUR }), /changed or is damaged/);
});

test('a stop in the middle of a rewrite leaves the memory as it was', () => {
  const { dir, log, make, owner } = world();
  log.append({ a: 1 });
  writeFileSync(join(dir, 'memory.00000000-0000-4000-8000-000000000000.jsonl'), '{"s":"AAAA"}\n');
  writeFileSync(join(dir, 'memory.00000000-0000-4000-8000-000000000001.jsonl.tmp'), '{"s":"AA');
  const next = make();
  next.unlock(owner, { forMs: HOUR });
  assert.deepEqual(next.records, [{ a: 1 }]);
  assert.equal(readdirSync(dir).length, 2);
});

test('a new key takes over, and the old one opens nothing', () => {
  const { log, make, owner } = world();
  log.append({ a: 1 });
  const recovery = randomBytes(32);
  assert.throws(() => make().changeKey(randomBytes(32), recovery), WrongKeyError);
  make().changeKey(owner, recovery);
  assert.throws(() => make().unlock(owner, { forMs: HOUR }), WrongKeyError);
  const next = make();
  next.unlock(recovery, { forMs: HOUR });
  assert.deepEqual(next.records, [{ a: 1 }]);
});

test('a lost key with an old head opens nothing written after the change', () => {
  const { dir, log, make, owner } = world();
  log.append({ a: 1 });
  const head = readFileSync(join(dir, 'memory.head'), 'utf8');
  const before = lines(dir);
  const recovery = randomBytes(32);
  make().changeKey(owner, recovery);
  const next = make();
  next.unlock(recovery, { forMs: HOUR });
  next.append({ after: 2 });
  const after = readFileSync(lines(dir), 'utf8');
  writeFileSync(join(dir, 'memory.head'), head);
  writeFileSync(before, after);
  assert.throws(() => make().unlock(owner, { forMs: HOUR }), /changed or is damaged/);
});

test('a bad new key leaves the old one in charge', () => {
  const { log, make, owner } = world();
  log.append({ a: 1 });
  assert.throws(() => make().changeKey(owner, Buffer.from('short')), TypeError);
  const next = make();
  next.unlock(owner, { forMs: HOUR });
  assert.deepEqual(next.records, [{ a: 1 }]);
});

test('the graph works on it, and the owner can still decide while it is locked', async () => {
  const { dir, log, make, owner } = world();
  const graph = new Graph(log);
  const fact = graph.learn({ subject: 'Emma', relation: 'works at', object: 'Northwind', source: 'owner' });
  graph.learn({ subject: 'Emma', relation: 'likes', object: 'tea', source: 'owner' });
  assert.equal(graph.forget(fact.id), true);
  assert.deepEqual(graph.about('emma').map((f) => f.object), ['tea']);

  const receipts = new Receipts(new Log(join(dir, 'receipts.log')));
  const ran = [];
  const gate = new Gate({ rulesLog: new Log(join(dir, 'rules.log')), heldLog: new Log(join(dir, 'held.log')), receipts, graph, actions: { 'mail.send': async () => ran.push(1) } });
  const { id } = await gate.request({ actor: 'sam', action: 'mail.send' });
  log.lock();
  assert.equal((await gate.approve(id)).state, 'done');
  assert.equal(ran.length, 1);
  assert.ok(receipts.log.records.some((r) => r.kind === 'not learned'));
  const next = make();
  next.unlock(owner, { forMs: HOUR });
  assert.equal(next.records.length, 1);
});
