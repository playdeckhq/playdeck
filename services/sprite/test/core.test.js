import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Gate } from '../src/gate.js';
import { Graph } from '../src/graph.js';
import { Log } from '../src/log.js';
import { checkRule, decide } from '../src/policy.js';
import { Receipts } from '../src/receipts.js';

const folder = () => mkdtempSync(join(tmpdir(), 'sprite-test-'));

function world() {
  const dir = folder();
  const clock = { at: new Date('2026-11-25T10:00:00Z') };
  const now = () => clock.at;
  const ran = [];
  const receipts = new Receipts(new Log(join(dir, 'receipts.jsonl')), { now });
  const graph = new Graph(new Log(join(dir, 'graph.jsonl')), { now });
  const actions = { 'mail.send': async (p) => { ran.push(p); return 'sent'; }, 'mail.break': async () => { throw new Error('service down'); } };
  const make = () => new Gate({ rulesLog: new Log(join(dir, 'rules.jsonl')), heldLog: new Log(join(dir, 'held.jsonl')), receipts, graph, actions, now });
  return { dir, clock, ran, receipts, graph, make, gate: make() };
}
const mail = { actor: 'sam', action: 'mail.send', params: { to: 'x' } };

test('with no rule the owner is asked', () => assert.equal(decide([], { action: 'mail.send', actor: 'sam' }).effect, 'ask'));

test('named actor beats longer pattern beats stricter effect', () => {
  const rules = [{ action: '*', effect: 'deny' }, { action: 'mail.*', effect: 'ask' }, { action: 'mail.send', effect: 'allow' }];
  assert.equal(decide(rules, { action: 'mail.send', actor: 'sam' }).effect, 'allow');
  assert.equal(decide(rules, { action: 'mail.read', actor: 'sam' }).effect, 'ask');
  assert.equal(decide(rules, { action: 'files.read', actor: 'sam' }).effect, 'deny');
  assert.equal(decide([...rules, { action: 'mail.*', actor: 'sam', effect: 'deny' }], { action: 'mail.send', actor: 'sam' }).effect, 'deny');
  assert.equal(decide([{ action: 'a', effect: 'allow' }, { action: 'a', effect: 'deny' }], { action: 'a' }).effect, 'deny');
  assert.equal(decide([{ action: 'mail.*', effect: 'allow' }], { action: 'mailbox.read' }).effect, 'ask');
});

test('bad rules are refused', () => {
  for (const rule of [{}, { action: 'Mail', effect: 'allow' }, { action: 'mail.*', effect: 'yes' }, { action: '*', effect: 'allow', perDay: 0 }, { action: '*', effect: 'allow', actor: '' }]) {
    assert.throws(() => checkRule(rule));
  }
});

test('allowed runs, denied does not, unknown is refused, each with a receipt', async () => {
  const { gate, ran, receipts } = world();
  gate.setRules([{ action: 'mail.send', effect: 'allow' }, { action: 'mail.break', effect: 'deny' }]);
  assert.equal((await gate.request(mail)).state, 'done');
  assert.equal((await gate.request({ ...mail, action: 'mail.break' })).state, 'refused');
  assert.equal((await gate.request({ ...mail, action: 'toString' })).state, 'refused');
  assert.equal(ran.length, 1);
  assert.deepEqual(receipts.log.records.map((r) => r.kind), ['rules', 'done', 'refused', 'refused']);
});

test('a daily limit turns into asking, and resets the next day', async () => {
  const { gate, clock } = world();
  gate.setRules([{ action: 'mail.send', effect: 'allow', perDay: 1 }]);
  assert.equal((await gate.request(mail)).state, 'done');
  assert.equal((await gate.request(mail)).state, 'held');
  clock.at = new Date('2026-11-26T10:00:00Z');
  assert.equal((await gate.request(mail)).state, 'done');
});

test('a held request runs once, as saved, also after a restart', async () => {
  const { gate, ran, make } = world();
  const params = { to: 'x' };
  const { id } = await gate.request({ ...mail, params });
  params.to = 'changed';
  const restarted = make();
  assert.equal((await restarted.approve(id)).state, 'done');
  assert.deepEqual(ran, [{ to: 'x' }]);
  await assert.rejects(restarted.approve(id), /already approved/);
  assert.throws(() => restarted.decline(id), /already approved/);
  await assert.rejects(restarted.approve('nope'), /no such request/);
});

test('a held request lapses after two days', async () => {
  const { gate, clock, ran } = world();
  const { id } = await gate.request(mail);
  clock.at = new Date('2026-11-27T10:00:01Z');
  await assert.rejects(gate.approve(id), /already lapsed/);
  assert.equal(ran.length, 0);
});

test('a failing action is a failed receipt, not a crash', async () => {
  const { gate, receipts } = world();
  gate.setRules([{ action: '*', effect: 'allow' }]);
  assert.deepEqual(await gate.request({ ...mail, action: 'mail.break' }), { state: 'failed', why: 'service down' });
  assert.equal(receipts.log.records.at(-1).detail.error, 'service down');
});

test('three same choices suggest a rule and change nothing until accepted', async () => {
  const { gate } = world();
  for (let i = 0; i < 3; i += 1) await gate.approve((await gate.request(mail)).id);
  const [{ rule, times }] = gate.suggestions();
  assert.deepEqual([rule, times], [{ action: 'mail.send', actor: 'sam', effect: 'allow' }, 3]);
  assert.equal((await gate.request(mail)).state, 'held');
  gate.setRules([rule]);
  assert.equal((await gate.request(mail)).state, 'done');
  assert.deepEqual(gate.suggestions(), []);
});

test('a decline in between starts the count again', async () => {
  const { gate } = world();
  for (const yes of [true, true, false, true]) {
    const { id } = await gate.request(mail);
    if (yes) await gate.approve(id); else gate.decline(id);
  }
  assert.deepEqual(gate.suggestions(), []);
});

test('a changed receipt shows', async () => {
  const { gate, receipts } = world();
  gate.setRules([{ action: '*', effect: 'allow' }]);
  await gate.request(mail);
  assert.equal(receipts.firstBroken(), null);
  receipts.log.records[0].detail = { rules: [] };
  assert.equal(receipts.firstBroken(), 1);
});

test('the graph links, strengthens, replaces and walks', () => {
  const { graph } = world();
  graph.learn({ subject: 'Owner', relation: 'works with', object: 'Sam', source: 'owner' });
  assert.equal(graph.learn({ subject: 'owner', relation: 'Works  With', object: 'sam', source: 'owner' }).times, 2);
  graph.learn({ subject: 'Sam', relation: 'leads', object: 'Design', source: 'owner' });
  graph.learn({ subject: 'owner', relation: 'home', object: 'Lisbon', source: 'owner', only: true });
  graph.learn({ subject: 'owner', relation: 'home', object: 'Oslo', source: 'owner', only: true });
  assert.deepEqual(graph.about('owner', { depth: 1 }).map((f) => f.object).sort(), ['Oslo', 'Sam']);
  assert.ok(graph.about('owner').some((f) => f.object === 'Design'));
  assert.throws(() => graph.learn({ subject: 'a', relation: 'b', object: ' ', source: 'owner' }));
});

test('an outsider cannot teach or overwrite what the owner said', () => {
  const { graph } = world();
  graph.learn({ subject: 'owner', relation: 'home', object: 'Oslo', source: 'owner', only: true });
  graph.learn({ subject: 'owner', relation: 'home', object: 'Mars', source: 'outsider', only: true });
  assert.deepEqual(graph.about('owner').map((f) => f.object), ['Oslo']);
  assert.equal(graph.about('owner', { outsiders: true }).length, 2);
  assert.throws(() => graph.learn({ subject: 'a', relation: 'b', object: 'c', source: 'system' }), /unknown source/);
});

test('forgetting removes the words from disk', () => {
  const { graph, dir } = world();
  const { id } = graph.learn({ subject: 'owner', relation: 'likes', object: 'secretword', source: 'owner' });
  assert.equal(graph.forget(id), true);
  assert.equal(graph.forget(id), false);
  assert.ok(!readFileSync(join(dir, 'graph.jsonl'), 'utf8').includes('secretword'));
});

test('a torn last line is dropped, damage elsewhere stops the start', () => {
  const path = join(folder(), 'log.jsonl');
  new Log(path).append({ a: 'é' });
  appendFileSync(path, '{"b":');
  const log = new Log(path);
  log.append({ c: 1 });
  assert.deepEqual(new Log(path).records, [{ a: 'é' }, { c: 1 }]);
  writeFileSync(path, 'oops\n{"c":1}\n');
  assert.throws(() => new Log(path), /line 1 is damaged/);
});
