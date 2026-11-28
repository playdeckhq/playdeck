import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Log } from '../src/log.js';
import { SleepDiary } from '../src/sleep.js';

const START = new Date('2026-11-27T10:00:00Z');
const at = (minutes) => new Date(START.getTime() + minutes * 60_000);
const iso = (minutes) => at(minutes).toISOString();

function diary() {
  const path = join(mkdtempSync(join(tmpdir(), 'sleep-test-')), 'sleep.jsonl');
  return { path, open: (started) => new SleepDiary({ log: new Log(path), started }) };
}

test('a machine that beats every tick never slept, and is awake since its first beat', () => {
  const { open } = diary();
  const sleep = open(at(0));
  for (let tick = 0; tick <= 20; tick += 1) sleep.beat(at(tick / 2));
  assert.deepEqual(sleep.recent(), { sleeps: [], awakeSince: iso(0), began: iso(0) });
  assert.equal(sleep.log.records.length, 1);
});

test('a gap of over two minutes in the same process is a warm sleep that ends at the next beat', () => {
  const { open } = diary();
  const sleep = open(at(0));
  sleep.beat(at(0));
  sleep.beat(at(2));
  assert.deepEqual(sleep.recent().sleeps, []);
  sleep.beat(at(45));
  assert.deepEqual(sleep.recent(), { sleeps: [{ from: iso(2), to: iso(45) }], awakeSince: iso(45), began: iso(0) });
});

test('after a cold sleep the new process counts the gap up to its own start, from the beat on disk', () => {
  const { open } = diary();
  open(at(0)).beat(at(5));
  const woken = open(at(70));
  woken.beat(at(70.5));
  assert.deepEqual(woken.recent(), { sleeps: [{ from: iso(5), to: iso(70) }], awakeSince: iso(70), began: iso(5) });
  woken.beat(at(71));
  assert.equal(woken.recent().sleeps.length, 1);
});

test('a quick restart is not a sleep', () => {
  const { open } = diary();
  const before = open(at(0));
  before.beat(at(0));
  before.beat(at(0.5));
  const restarted = open(at(1.5));
  restarted.beat(at(2));
  assert.deepEqual(restarted.recent(), { sleeps: [], awakeSince: iso(0), began: iso(0) });
});

test('recent gives the last n sleeps, oldest first', () => {
  const { open } = diary();
  const sleep = open(at(0));
  for (let n = 0; n < 5; n += 1) sleep.beat(at(n * 10));
  assert.deepEqual(sleep.recent(2).sleeps, [{ from: iso(20), to: iso(30) }, { from: iso(30), to: iso(40) }]);
  assert.deepEqual(sleep.recent(0).sleeps, []);
  assert.equal(open(at(41)).recent(10).sleeps.length, 4);
  assert.equal(new SleepDiary({ log: new Log(join(mkdtempSync(join(tmpdir(), 'sleep-test-')), 'sleep.jsonl')) }).recent().awakeSince, null);
});

test('a diary kept before it noted when it began starts at its oldest sleep', () => {
  const { path, open } = diary();
  new Log(path).rewrite([{ from: iso(5), to: iso(30) }, { beat: iso(40), started: iso(0), since: iso(30) }]);
  const sleep = open(at(0));
  sleep.beat(at(40.5));
  assert.equal(sleep.recent().began, iso(5));
});
