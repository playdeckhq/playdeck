import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Jobs } from '../src/jobs.js';

const later = () => {
  let end;
  const work = new Promise((resolve, reject) => { end = { resolve, reject }; });
  return { work: () => work, ...end };
};

test('quick work is answered at once, with its error when it fails', async () => {
  const jobs = new Jobs();
  assert.deepEqual(await jobs.begin(async () => 7), { value: 7 });
  assert.deepEqual(await jobs.begin(() => undefined), { value: undefined });
  await assert.rejects(jobs.begin(() => { throw new Error('no'); }), /no/);
  await assert.rejects(jobs.begin(async () => { throw new Error('not now'); }), /not now/);
});

test('slow work is answered with a ticket, and the answer is handed over once', async () => {
  const jobs = new Jobs({ patienceMs: 5 });
  const slow = later();
  const { job } = await jobs.begin(slow.work);
  assert.deepEqual(await jobs.wait(job), { job });
  slow.resolve('done');
  assert.deepEqual(await jobs.wait(job), { value: 'done' });
  assert.equal(await jobs.wait(job), null);
  assert.equal(await jobs.wait('someone else'), null);
});

test('slow work that fails says so to whoever holds the ticket', async () => {
  const jobs = new Jobs({ patienceMs: 5 });
  const slow = later();
  const { job } = await jobs.begin(slow.work);
  slow.reject(new Error('the reader stopped'));
  await assert.rejects(jobs.wait(job), /the reader stopped/);
  assert.equal(await jobs.wait(job), null);
});

test('an answer nobody comes for is dropped', async () => {
  const jobs = new Jobs({ patienceMs: 5, keepMs: 5 });
  const slow = later();
  const { job } = await jobs.begin(slow.work);
  slow.resolve('done');
  await new Promise((resolve) => { setTimeout(resolve, 30); });
  assert.equal(await jobs.wait(job), null);
});
