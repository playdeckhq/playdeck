import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Machine } from '../src/machine.js';
import { world } from './helpers.js';

// A Sprite as `sprite-env` shows it, with its save points in a list and the newest five mounted under `mounted`.
function sprite(clock) {
  const mounted = mkdtempSync(join(tmpdir(), 'mounted-'));
  const points = [{ id: 'Current', create_time: '2026-11-25T09:00:00Z', is_auto: false }, { id: 'v1', create_time: '2026-11-24T21:02:20.045924436Z', comment: 'initial checkpoint', is_auto: false }];
  const ran = [];
  const run = async (command, args) => {
    ran.push(args.join(' '));
    const said = args.join(' ');
    if (said === 'info') return JSON.stringify({ org: '', sprite_id: 'sprite-secret', sprite_name: 'playdeck', sprite_url: 'https://playdeck-x.sprites.app', version: '0.0.5' });
    if (said === 'services list') return JSON.stringify([{ name: 'web', cmd: 'node', args: ['src/server.js'], dir: '/home/sprite/app', http_port: 8080, state: { status: 'running', pid: 8312, started_at: '2026-11-26T14:03:30.095211542Z' } }]);
    if (said === 'checkpoints list') return JSON.stringify(points);
    if (args[1] === 'create') {
      const id = `v${points.length}`;
      points.push({ id, create_time: clock.at.toISOString(), comment: args[3], is_auto: false });
      return `Checkpoint ${id} created successfully`;
    }
    if (args[1] === 'restore') return 'Restore started';
    throw new Error(`not a command here: ${said}`);
  };
  const past = (id, facts) => {
    mkdirSync(join(mounted, id, 'home/sprite/data'), { recursive: true });
    writeFileSync(join(mounted, id, 'home/sprite/data/open.jsonl'), facts.map((f, i) => JSON.stringify({ op: 'learn', id: `f${i}`, at: '2026-11-24T10:00:00Z', source: 'owner', ...f })).join('\n') + (facts.length ? '\n' : ''));
  };
  return { machine: new Machine({ run, checkpointsDir: mounted }), ran, points, past };
}

const heldReply = (agent) => agent.gate.request({ actor: 'github:sam', action: 'github.comment', params: { repo: 'acme/site', issue: 4, body: 'Fixed in 1.2.' } });

test('a yes to something that leaves the machine is preceded by a save point named for it', async () => {
  const clock = { at: new Date('2026-11-25T10:00:00Z') };
  const fake = sprite(clock);
  const { agent, enroll } = world({ machine: fake.machine, github: () => ({ html_url: 'https://github.test/c/1' }) });
  enroll();
  const first = await heldReply(agent);
  const second = await heldReply(agent);
  assert.equal((await agent.approve(first.id)).state, 'done');
  assert.equal((await agent.approve(second.id)).state, 'done');
  const made = fake.ran.filter((r) => r.startsWith('checkpoints create'));
  assert.equal(made.length, 1, 'acts ten minutes apart or less share one save point');
  assert.match(made[0], /--comment Before: /);
  assert.ok(agent.receipts.log.records.some((r) => r.kind === 'saved'));
});

test('without a Sprite under it the replica works as before and says there is no machine', async () => {
  const { agent, enroll } = world({ github: () => ({ html_url: 'https://github.test/c/1' }) });
  enroll();
  const held = await heldReply(agent);
  assert.equal((await agent.approve(held.id)).state, 'done');
  assert.deepEqual(await agent.machineView(), { available: false });
  assert.equal(agent.receipts.log.records.some((r) => r.kind === 'saved' || r.kind === 'not saved'), false);
  await agent.tick();
});

test('the machine page shows what the machine is, and nothing it runs on', async () => {
  const fake = sprite({ at: new Date('2026-11-25T10:00:00Z') });
  const { agent, clock } = world({ machine: fake.machine });
  await agent.tick();
  clock.at = new Date(clock.at.getTime() + 30_000);
  await agent.tick();
  const view = await agent.machineView();
  assert.equal(view.name, 'playdeck');
  assert.equal(view.saves.count, fake.points.length - 1);
  assert.deepEqual(view.services, [{ name: 'web', status: 'running', since: '2026-11-26T14:03:30.095Z', restarts: undefined }]);
  const text = JSON.stringify(view);
  for (const inner of ['sprite-secret', '/home/sprite/app', 'src/server.js']) assert.equal(text.includes(inner), false, inner);
  // The pid as a whole number: memory and uptime figures can hold the same digits inside a longer one.
  assert.doesNotMatch(text, /(?<!\d)8312(?!\d)/);
  assert.equal(view.sleep.since, '2026-11-25T10:00:00.000Z');
});

test('it saves itself once a day', async () => {
  const fake = sprite({ at: new Date('2026-11-25T10:00:00Z') });
  const { agent, clock } = world({ machine: fake.machine });
  await agent.tick();
  clock.at = new Date('2026-11-25T20:00:00Z');
  await agent.tick();
  clock.at = new Date('2026-11-26T10:00:01Z');
  await agent.tick();
  assert.equal(fake.ran.filter((r) => r === 'checkpoints create --comment Nightly').length, 2);
});

test('going back takes a fresh passkey touch, saves the present first, and locks the memory', async () => {
  const clock = { at: new Date('2026-11-25T10:00:00Z') };
  const fake = sprite(clock);
  const { agent, enroll } = world({ machine: fake.machine });
  const { passkey } = enroll();
  clock.at = new Date('2026-11-25T11:00:00Z');
  const point = await agent.saveNow('Saved by you');
  await assert.rejects(agent.goBack(point.id, { id: passkey.id, challenge: 'made-up' }));
  assert.equal(fake.ran.some((r) => r.startsWith('checkpoints restore')), false);
  const challenge = agent.owner.challenge();
  await agent.goBack(point.id, passkey.answer(challenge));
  const order = fake.ran.filter((r) => /create|restore/.test(r));
  assert.deepEqual(order, ['checkpoints create --comment Saved by you', 'checkpoints create --comment Before going back to v2', 'checkpoints restore v2']);
  assert.equal(agent.memory.unlocked, false);
  await assert.rejects(agent.goBack(point.id, passkey.answer(challenge)), 'a passkey answer is good once');
  await assert.rejects(agent.goBack(point.id, { ...passkey.answer(challenge), challenge: `${challenge}=` }), 'nor under another spelling');
  assert.equal(fake.ran.filter((r) => r.startsWith('checkpoints restore')).length, 1);
});

test('it will not go back to before the owner arrived, when the setup code still worked', async () => {
  const clock = { at: new Date('2026-11-25T10:00:00Z') };
  const fake = sprite(clock);
  const { agent, enroll } = world({ machine: fake.machine });
  const { passkey } = enroll();
  const { points } = await agent.savesView();
  assert.match(points.find((p) => p.id === 'v1').blocked, /before you became its owner/);
  await assert.rejects(agent.goBack('v1', passkey.answer(agent.owner.challenge())), /undo/);
  assert.equal(fake.ran.some((r) => r.startsWith('checkpoints restore')), false);
});

test('a key taken away stays away: older save points are shut', async () => {
  const shared = { at: new Date('2026-11-25T10:00:00Z') };
  const fake = sprite(shared);
  const { agent, enroll, clock } = world({ machine: fake.machine });
  // The Sprite stamps save points by the same clock the replica stamps its receipts with.
  Object.defineProperty(shared, 'at', { get: () => clock.at });
  enroll();
  clock.at = new Date('2026-11-25T11:00:00Z');
  const before = await agent.saveNow('Saved by you');
  clock.at = new Date('2026-11-25T12:00:00Z');
  agent.disconnectHelper(agent.connectHelper('Cursor').id);
  clock.at = new Date('2026-11-25T13:00:00Z');
  const after = await agent.saveNow('Saved by you');
  const { points } = await agent.savesView();
  assert.match(points.find((p) => p.id === before.id).blocked, /took away a key/);
  assert.equal(points.find((p) => p.id === after.id).blocked, undefined);
});

test('a replaced GitHub secret stays dead: only points where it was live are shut', async () => {
  const shared = { at: new Date('2026-11-25T10:00:00Z') };
  const fake = sprite(shared);
  const { agent, enroll, clock } = world({ machine: fake.machine });
  Object.defineProperty(shared, 'at', { get: () => clock.at });
  enroll();
  clock.at = new Date('2026-11-25T11:00:00Z');
  const noSecret = await agent.saveNow('Saved by you');
  clock.at = new Date('2026-11-25T11:30:00Z');
  agent.hook.make();
  clock.at = new Date('2026-11-25T12:00:00Z');
  const liveSecret = await agent.saveNow('Saved by you');
  clock.at = new Date('2026-11-25T12:30:00Z');
  agent.hook.make();
  clock.at = new Date('2026-11-25T13:00:00Z');
  const newSecret = await agent.saveNow('Saved by you');
  const { points } = await agent.savesView();
  const blocked = (point) => points.find((p) => p.id === point.id).blocked;
  // Going back there only turns the hook off, which brings nothing back.
  assert.equal(blocked(noSecret), undefined);
  assert.match(blocked(liveSecret), /GitHub's secret/);
  assert.equal(blocked(newSecret), undefined);
});

test('going back on a machine with no Sprite says so before it spends the passkey', async () => {
  const { agent, enroll } = world();
  const { passkey } = enroll();
  const challenge = agent.owner.challenge();
  await assert.rejects(agent.goBack('v1', passkey.answer(challenge)), /Only on a Sprite/);
  agent.owner.confirm(passkey.answer(challenge));
});

test('it will not go back past a new key, which would bring the retired one back', async () => {
  const shared = { at: new Date('2026-11-25T10:00:00Z') };
  const fake = sprite(shared);
  const { agent, enroll, clock } = world({ machine: fake.machine });
  // The Sprite stamps save points by the same clock the replica stamps its receipts with.
  Object.defineProperty(shared, 'at', { get: () => clock.at });
  const { passkey } = enroll();
  clock.at = new Date('2026-11-25T11:00:00Z');
  const point = await agent.saveNow('Saved by you');
  clock.at = new Date('2026-11-25T12:00:00Z');
  agent.receipts.add('changed the key', {});
  const { points } = await agent.savesView();
  assert.match(points.find((p) => p.id === point.id).blocked, /new recovery key/);
  await assert.rejects(agent.goBack(point.id, passkey.answer(agent.owner.challenge())), /undo/);
  assert.equal(fake.ran.some((r) => r.startsWith('checkpoints restore')), false);
});

test('at the family dinner each past self knows only what was open then and is still open now', async () => {
  const clock = { at: new Date('2026-11-27T10:00:00Z') };
  const fake = sprite(clock);
  fake.points.push({ id: 'v2', create_time: '2026-11-26T08:00:00Z', comment: 'Nightly', is_auto: false });
  fake.past('v2', [{ subject: 'owner', relation: 'works on', object: 'Tide' }, { subject: 'owner', relation: 'lives in', object: 'Lisbon' }]);
  fake.past('v1', []);
  const asked = [];
  const { agent } = world({ machine: fake.machine, model: (body) => { asked.push(body.messages[0].content); return { content: `answer ${asked.length}` }; } });
  agent.open.learn({ subject: 'owner', relation: 'works on', object: 'Tide', source: 'owner' });
  const { selves } = await agent.dinner('What do you work on?');
  assert.deepEqual(selves.map((s) => s.id), ['today', 'v2', 'v1']);
  const v2 = asked.find((a) => /26 November/.test(a));
  assert.match(v2, /works on: Tide/);
  assert.equal(v2.includes('Lisbon'), false, 'a fact no longer open stays off the table');
  assert.match(asked.find((a) => /24 November/.test(a)), /knew nothing written down yet/);
});
