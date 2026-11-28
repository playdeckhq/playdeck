import assert from 'node:assert/strict';
import test from 'node:test';
import { factHas, has } from '../src/leaveout.js';
import { world } from './helpers.js';

const LEFT = ['acme'];
const fact = (relation, object) => ({ subject: 'owner', relation, object });

function quiet(model) {
  const w = world({ model });
  w.enroll();
  w.agent.config.set({ leaveOut: LEFT });
  return w;
}

test('a name is found in handles, domains and any case, and nothing is found without names', () => {
  for (const text of ['Acme', '@acmehq', 'www.acme.test', 'ACME Cards']) assert.equal(has(LEFT, text), true, text);
  assert.equal(has(LEFT, 'ac me', null, undefined), false);
  assert.equal(has([], 'acme'), false);
  assert.equal(factHas(LEFT, fact('is, at Acme,', 'engineer')), true);
});

test('what was read on a profile comes back without them, and they are not kept if sent anyway', async () => {
  const w = quiet();
  w.agent.profiles.read = async () => ({ from: 'x.com/alex', facts: [fact('works at', 'Acme'), fact('builds', 'tide clocks')], habits: ['Always tags @acmehq', 'Short'] });
  const found = await w.agent.readProfile('x', 'alex');
  assert.deepEqual([found.facts.map((f) => f.object), found.habits, found.leftOut], [['tide clocks'], ['Short'], 2]);
  assert.deepEqual(w.agent.keepProfile({ from: 'x.com/alex', facts: [fact('works at', 'Acme'), fact('builds', 'tide clocks')], habits: ['Says acme'] }), { kept: 1 });
  assert.deepEqual(w.agent.mine.facts.map((f) => f.object), ['tide clocks']);
});

test('they are not learned from a talk, and a fact from before is not recalled', async () => {
  const replies = [{ content: 'ok' }, { content: '{"facts":[{"subject":"owner","relation":"works at","object":"Acme"},{"subject":"owner","relation":"likes","object":"tea"}]}' }];
  const w = quiet(() => replies.shift());
  w.agent.mine.learn({ ...fact('worked at', 'Acme Labs'), source: 'owner' });
  const { learned } = await w.agent.talk('I work at Acme and like tea');
  assert.deepEqual(learned.map((f) => f.object), ['tea']);
  const system = w.calls.find((c) => c.to === 'model').body.messages[0].content;
  assert.ok(!system.includes('Acme Labs'));
});

test('words with one wait for the owner, whatever the rule', async () => {
  const w = quiet();
  w.agent.gate.setRules([{ action: '*', effect: 'allow' }]);
  const ask = (text) => w.agent.gate.request({ actor: 'visitor', action: 'note.leave', params: w.agent.abilities['note.leave'].check({ from: 'Sam', note: text }) });
  const [held, done] = [await ask('Say hi to acme'), await ask('Say hi')];
  assert.equal(held.state, 'held');
  assert.match(held.why, /leave out/);
  assert.equal(done.state, 'done');
});
