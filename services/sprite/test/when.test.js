import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dayOf, friendly, spelledOut, zoneOf } from '../src/when.js';

// 04:27 in India on 27 Nov is still 26 Nov on the server's clock: the case that made "tomorrow" land a day early.
const lateNight = new Date('2026-11-26T22:57:00Z');

test('a known zone is kept and anything else becomes UTC', () => {
  assert.equal(zoneOf('Asia/Kolkata'), 'Asia/Kolkata');
  for (const bad of ['Mars/Olympus', '', null, 42, 'x'.repeat(65)]) assert.equal(zoneOf(bad), 'UTC');
});

test('the model is told the owner\'s own day and offset', () => {
  assert.equal(spelledOut(lateNight, 'Asia/Kolkata'), 'Friday 27 November 2026, 04:27 in Asia/Kolkata (UTC+05:30)');
  assert.equal(spelledOut(lateNight, 'nowhere'), 'Thursday 26 November 2026, 22:57 in UTC (UTC+00:00)');
});

test('for a stranger the model is told the owner\'s day, and neither the hour nor the zone', () => {
  assert.equal(dayOf(lateNight, 'Asia/Kolkata'), 'Friday 27 November 2026');
  assert.equal(dayOf(lateNight, 'nowhere'), 'Thursday 26 November 2026');
});

test('a time for people is short and local', () => {
  assert.equal(friendly('2026-11-28T04:30:00.000Z', 'Asia/Kolkata'), 'Sat 28 Nov, 10:00');
  assert.equal(friendly('2026-11-28T04:30:00.000Z', 'UTC'), 'Sat 28 Nov, 04:30');
  assert.equal(friendly('not a time', 'UTC'), 'not a time');
});
