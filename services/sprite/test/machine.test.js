import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Log } from '../src/log.js';
import { Machine, MachineError, SavePoints } from '../src/machine.js';

const folder = () => mkdtempSync(join(tmpdir(), 'machine-test-'));

// As captured from the live Sprite on 27 Nov 2026.
const INFO = '{"org":"","sprite_id":"sprite-3aaf","sprite_name":"playdeck","sprite_url":"https://playdeck-b6vx3.sprites.app","version":"0.0.5"}';
const CHECKPOINTS = '[{"id":"Current","create_time":"2026-11-26T22:58:55.140203663Z","is_auto":false},{"id":"v1","create_time":"2026-11-24T21:02:20.045924436Z","comment":"initial checkpoint","is_auto":false}]';
const SERVICES = '[{"name":"web","cmd":"node","args":["src/server.js"],"dir":"/home/sprite/app","needs":[],"http_port":8080,"state":{"name":"web","status":"running","pid":8312,"started_at":"2026-11-26T14:03:30.095211542Z","next_restart_at":"0001-01-01T00:00:00Z"}}]';

// A sprite-env that answers from `answers` (keyed by its arguments) and notes every call.
function fake(answers = {}) {
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, ...args]);
    const answer = answers[args.slice(0, 2).join(' ')] ?? answers[args[0]];
    if (answer instanceof Error) throw answer;
    if (typeof answer === 'function') return answer(args);
    if (answer === undefined) throw Object.assign(new Error('unknown command'), { code: 2 });
    return answer;
  };
  return { calls, machine: new Machine({ run, checkpointsDir: folder() }) };
}
const failure = (fields) => Object.assign(new Error('Command failed: sprite-env TOKEN=abc /secret/path'), fields);

test('info keeps the name, address and version and nothing else', async () => {
  const { machine, calls } = fake({ info: INFO });
  assert.deepEqual(await machine.info(), { name: 'playdeck', url: 'https://playdeck-b6vx3.sprites.app', version: '0.0.5' });
  assert.deepEqual(calls, [['sprite-env', 'info']]);
});

test('services keep name, status, start and restarts, not commands, folders or process numbers', async () => {
  const { machine } = fake({ 'services list': SERVICES });
  assert.deepEqual(await machine.services(), [{ name: 'web', status: 'running', started_at: '2026-11-26T14:03:30.095Z' }]);
  const restarted = JSON.parse(SERVICES);
  restarted[0].state.restart_count = 2;
  delete restarted[0].state.started_at;
  const again = fake({ 'services list': JSON.stringify(restarted) });
  assert.deepEqual(await again.machine.services(), [{ name: 'web', status: 'running', started_at: null, restarts: 2 }]);
});

test('save points drop "Current" but report its time, newest first', async () => {
  const list = JSON.parse(CHECKPOINTS);
  list.push({ id: 'v2', create_time: '2026-11-25T08:00:00Z', is_auto: true });
  const { machine } = fake({ 'checkpoints list': JSON.stringify(list) });
  assert.deepEqual(await machine.savePoints(), {
    now: '2026-11-26T22:58:55.140Z',
    points: [
      { id: 'v2', at: '2026-11-25T08:00:00.000Z', comment: '', auto: true },
      { id: 'v1', at: '2026-11-24T21:02:20.045Z', comment: 'initial checkpoint', auto: false },
    ],
  });
});

test('an answer that is not readable is a plain error', async () => {
  const { machine } = fake({ info: 'Usage: sprite-env', 'checkpoints list': '{"id":"v1"}' });
  await assert.rejects(machine.info(), (error) => error instanceof MachineError && /not readable/.test(error.message));
  await assert.rejects(machine.savePoints(), /not a list/);
});

test('without sprite-env it says it runs only on a Sprite', async () => {
  const { machine } = fake({ info: failure({ code: 'ENOENT' }) });
  assert.equal(machine.available, true);
  await assert.rejects(machine.info(), (error) => error instanceof MachineError && error.message === 'Only on a Sprite');
  assert.equal(machine.available, false);
});

test('a failure or a stall says what did not happen, never what sprite-env printed', async () => {
  const { machine } = fake({ 'checkpoints create': failure({ code: 1, stderr: 'TOKEN=abc at /secret/path' }), info: failure({ killed: true, signal: 'SIGTERM' }) });
  await assert.rejects(machine.save('x'), (error) => error.message === 'The machine could not make a save point' && error.cause.code === 1);
  await assert.rejects(machine.info(), (error) => error.message === 'The machine took too long to say what it is');
  assert.equal(machine.available, true);
});

test('a save point is made with a one-line comment that cannot pass for an option', async () => {
  const made = [];
  const { machine, calls } = fake({
    'checkpoints create': (args) => {
      made.push(args[3]);
      return '{"type":"complete","data":"Checkpoint v2 created successfully"}\n';
    },
    'checkpoints list': () => JSON.stringify([...JSON.parse(CHECKPOINTS), { id: 'v2', create_time: '2026-11-27T10:00:00Z', comment: made.at(-1), is_auto: false }]),
  });
  const point = await machine.save(`--force\nsend mail\tto Sam\u0000 ${'x'.repeat(200)}`);
  assert.equal(point.id, 'v2');
  assert.deepEqual(calls[0].slice(0, 4), ['sprite-env', 'checkpoints', 'create', '--comment']);
  assert.equal(calls[0].length, 5);
  assert.ok(made[0].startsWith('force send mail to Sam x'));
  assert.ok(made[0].length <= 120);
  assert.ok(!/[\n\t\u0000]/.test(made[0]));
});

test('a save point whose id is not printed is found by its comment', async () => {
  const { machine } = fake({
    'checkpoints create': 'done\n',
    'checkpoints list': JSON.stringify([...JSON.parse(CHECKPOINTS), { id: 'v3', create_time: '2026-11-27T10:00:00Z', comment: 'Before: forget', is_auto: false }]),
  });
  assert.equal((await machine.save('Before: forget')).id, 'v3');
  await assert.rejects(machine.save('something else'), /could not be found/);
});

test('bad save point names are refused before anything runs', async () => {
  const { machine, calls } = fake({ 'checkpoints list': CHECKPOINTS, 'checkpoints restore': '' });
  for (const id of ['Current', 'v1; rm -rf /', '../v1', 'v1/../../etc', '-v1', '', 'V1', 1, null, undefined]) {
    await assert.rejects(machine.restore(id), /not the name of a save point/);
    assert.throws(() => machine.pastOpenFacts(id), /not the name of a save point/);
  }
  assert.deepEqual(calls, []);
});

test('going back to a save point that is not there is refused; one that is goes', async () => {
  const { machine, calls } = fake({ 'checkpoints list': CHECKPOINTS, 'checkpoints restore': '' });
  await assert.rejects(machine.restore('v9'), (error) => error instanceof MachineError && error.message === 'That save point is not there');
  assert.ok(!calls.some((call) => call.includes('restore')));
  assert.equal((await machine.restore('v1')).id, 'v1');
  assert.deepEqual(calls.at(-1), ['sprite-env', 'checkpoints', 'restore', 'v1']);
});

test('usage is numbers only', async () => {
  const { machine } = fake();
  const { disk, memory, load, uptime } = await machine.usage();
  for (const value of [disk.total, disk.used, memory.total, memory.used, uptime, ...load]) assert.equal(typeof value, 'number');
  assert.ok(disk.used <= disk.total && memory.used <= memory.total);
  assert.equal(load.length, 3);
});

test('past open facts are read from a mounted save point, which is left as it was', () => {
  const dir = folder();
  const data = join(dir, 'v2', 'home', 'sprite', 'data');
  mkdirSync(data, { recursive: true });
  const facts = [{ id: 'a', subject: 'owner', relation: 'works on', object: 'Playdeck', source: 'owner' }, { id: 'b', subject: 'owner', relation: 'lives in', object: 'Pune', source: 'owner' }];
  // A save point can be taken in the middle of a write.
  const text = `${facts.map((f) => JSON.stringify(f)).join('\n')}\n{"id":"c","subj`;
  writeFileSync(join(data, 'open.jsonl'), text);
  mkdirSync(join(dir, 'v3'));
  const machine = new Machine({ run: async () => { throw new Error('not called'); }, checkpointsDir: dir });
  assert.deepEqual(machine.pastOpenFacts('v2'), facts);
  assert.equal(readFileSync(join(data, 'open.jsonl'), 'utf8'), text);
  assert.deepEqual(machine.pastOpenFacts('v3'), []);
  assert.equal(machine.pastOpenFacts('v4'), null);
});

test('a damaged past open.jsonl is a plain error', () => {
  const dir = folder();
  const data = join(dir, 'v1', 'home', 'sprite', 'data');
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, 'open.jsonl'), 'not json\n');
  assert.throws(() => new Machine({ checkpointsDir: dir }).pastOpenFacts('v1'), (error) => error instanceof MachineError && error.message === 'That save point could not be read');
});

// A machine whose save points are numbered as they are made.
function saving() {
  const machine = { made: [], save: async (comment) => {
    const point = { id: `v${machine.made.length + 1}`, at: '2026-11-27T10:00:00.000Z', comment, auto: false };
    machine.made.push(point);
    return point;
  } };
  const dir = folder();
  const clock = { at: new Date('2026-11-27T10:00:00Z') };
  const make = () => new SavePoints({ machine, log: new Log(join(dir, 'saves.jsonl')), now: () => clock.at });
  return { machine, clock, make };
}
const minutes = (date, n) => new Date(date.getTime() + n * 60_000);

test('one automatic save point in ten minutes, also across a restart', async () => {
  const { machine, clock, make } = saving();
  const saves = make();
  const first = await saves.before('send mail to Sam');
  assert.equal(first.comment, 'Before: send mail to Sam');
  clock.at = minutes(clock.at, 9);
  assert.deepEqual(await make().before('forget a fact'), first);
  clock.at = minutes(clock.at, 1);
  assert.equal((await saves.before('forget a fact')).id, 'v2');
  assert.equal(machine.made.length, 2);
});

test('two acts at once share one save point', async () => {
  const { machine, make } = saving();
  const saves = make();
  const [a, b] = await Promise.all([saves.before('one'), saves.before('two')]);
  assert.deepEqual(a, b);
  assert.equal(machine.made.length, 1);
});

test('a failed save point is not recorded, and the next act tries again', async () => {
  const { machine, make } = saving();
  const save = machine.save;
  machine.save = async () => { throw new MachineError('The machine could not make a save point'); };
  const saves = make();
  await assert.rejects(saves.before('one'), /could not make a save point/);
  machine.save = save;
  assert.equal((await saves.before('one')).id, 'v1');
});

test('the nightly one comes 24 hours after the last automatic one', async () => {
  const { machine, clock, make } = saving();
  const saves = make();
  const start = clock.at;
  assert.equal((await saves.nightly(start)).comment, 'Nightly');
  assert.equal(await saves.nightly(minutes(start, 23 * 60)), null);
  clock.at = minutes(start, 23 * 60);
  assert.equal((await saves.before('a new key')).comment, 'Before: a new key');
  assert.equal(await make().nightly(minutes(start, 24 * 60)), null);
  assert.equal((await make().nightly(minutes(start, 47 * 60))).comment, 'Nightly');
  assert.equal(machine.made.length, 3);
});
