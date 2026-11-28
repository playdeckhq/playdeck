import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_HOURS, agreed, checkHours, checkMinutes, checkSlots, checkStart, freeTimes, offer, suiting } from '../src/meet.js';
import { span } from '../src/meetings.js';
import { AbilityError } from '../src/trouble.js';

// A Saturday morning in Lisbon, as on the day this was written: the week ahead starts on Monday 30 November.
const now = new Date('2026-11-28T10:00:00.000Z');
const lisbon = 'Europe/Lisbon';
const berlin = 'Europe/Berlin';
const alex = { days: [1, 2, 3, 4, 5], from: '11:00', to: '17:00', not: [{ day: 1, from: '13:00', to: '14:00' }] };

test('free times are inside the owner\'s hours, on their own clock, on the half hour', () => {
  const times = freeTimes({ now, zone: lisbon, hours: alex, minutes: 30 });
  assert.equal(times[0], '2026-11-30T11:00:00.000Z');
  assert.ok(!times.includes('2026-11-30T13:00:00.000Z') && !times.includes('2026-11-30T13:30:00.000Z'), 'the stretch that is never free');
  assert.ok(times.includes('2026-11-30T16:30:00.000Z') && !times.includes('2026-11-30T17:00:00.000Z'), 'the last start still ends inside the hours');
  assert.ok(times.every((time) => !time.startsWith('2026-11-28') && !time.startsWith('2026-11-29')), 'no weekend');
  // In Berlin the same hours are an hour earlier on the world's clock.
  assert.equal(freeTimes({ now, zone: berlin, hours: alex, minutes: 30 })[0], '2026-11-30T10:00:00.000Z');
});

test('a meeting already there takes its time, and one that only touches it does not', () => {
  const busy = [{ start: '2026-11-30T11:30:00.000Z', end: '2026-11-30T12:00:00.000Z' }];
  const times = freeTimes({ now, zone: lisbon, hours: alex, busy, minutes: 30 });
  assert.ok(times.includes('2026-11-30T11:00:00.000Z') && times.includes('2026-11-30T12:00:00.000Z'));
  assert.ok(!times.includes('2026-11-30T11:30:00.000Z'));
  assert.ok(!freeTimes({ now, zone: lisbon, hours: alex, busy, minutes: 60 }).includes('2026-11-30T11:00:00.000Z'), 'an hour from 11:00 would run into it');
});

test('nothing is offered inside the next three hours', () => {
  const monday = new Date('2026-11-30T10:45:00.000Z');
  assert.equal(freeTimes({ now: monday, zone: lisbon, hours: alex, minutes: 30 })[0], '2026-11-30T14:00:00.000Z');
});

test('the offer is a few times from each day, never the whole week', () => {
  const times = freeTimes({ now, zone: lisbon, hours: DEFAULT_HOURS, minutes: 30 });
  const offered = offer(times, lisbon);
  assert.equal(offered.length, 30);
  assert.ok(offered.length < times.length);
  const monday = offered.filter((time) => time.startsWith('2026-11-30'));
  assert.equal(monday.length, 6);
  assert.deepEqual([monday[0], monday.at(-1)], ['2026-11-30T09:00:00.000Z', '2026-11-30T16:30:00.000Z'], 'the first and the last of the day');
});

test('the one who answers keeps only what suits them, and says nothing of the rest', () => {
  const lena = { days: [1, 2, 3, 4, 5], from: '09:00', to: '16:00', not: [{ day: 1, from: '12:00', to: '16:00' }] };
  const slots = ['2026-11-30T11:00:00.000Z', '2026-12-01T11:00:00.000Z', '2026-12-01T16:00:00.000Z', '2026-11-20T11:00:00.000Z', '2027-01-05T11:00:00.000Z'];
  // Monday noon in Berlin is never free, Tuesday 17:00 in Berlin is past the hours, one is past and one too far off.
  assert.deepEqual(suiting({ slots, now, zone: berlin, hours: lena, minutes: 30 }), ['2026-12-01T11:00:00.000Z']);
});

test('the meeting is the earliest time both said, and only one that was offered', () => {
  const offered = ['2026-12-01T14:00:00.000Z', '2026-12-01T11:00:00.000Z'];
  assert.equal(agreed(offered, ['2026-12-01T14:00:00.000Z', '2026-12-01T11:00:00.000Z']), '2026-12-01T11:00:00.000Z');
  assert.equal(agreed(offered, ['2026-11-30T09:00:00.000Z']), null, 'a time that was never offered is not taken');
  assert.equal(agreed(offered, []), null);
});

test('what another replica sends is checked before anything is done with it', () => {
  assert.deepEqual(checkSlots(['2026-12-01T11:00:00.000Z', '2026-12-01T11:00:00.000Z']), ['2026-12-01T11:00:00.000Z']);
  for (const bad of [null, 'x', [1], ['2026-12-01T11:00:00Z'], ['2026-12-01 11:00'], Array(31).fill('2026-12-01T11:00:00.000Z')]) assert.throws(() => checkSlots(bad), AbilityError);
  assert.throws(() => checkStart('tomorrow at ten'), AbilityError);
  assert.equal(checkMinutes(10), 10);
  for (const bad of [0, 5, 12, 125, 'ten', null]) assert.throws(() => checkMinutes(bad), AbilityError);
});

test('hours are days and two times, with stretches that are never free', () => {
  assert.deepEqual(checkHours({ days: [5, 1, 1], from: '09:00', to: '12:00' }), { days: [1, 5], from: '09:00', to: '12:00', not: [] });
  for (const bad of [null, {}, { days: [], from: '09:00', to: '12:00' }, { days: [8], from: '09:00', to: '12:00' }, { days: [1], from: '9', to: '12:00' }, { days: [1], from: '12:00', to: '09:00' }, { days: [1], from: '09:00', to: '12:00', not: [{ day: 9, from: '10:00', to: '11:00' }] }]) {
    assert.throws(() => checkHours(bad), AbilityError);
  }
});

test('a meeting is said on the owner\'s clock, start to end', () => {
  assert.equal(span('2026-12-03T11:30:00.000Z', 10, lisbon), 'Thu 3 Dec, 11:30 to 11:40');
  assert.equal(span('2026-12-03T11:30:00.000Z', 30, berlin), 'Thu 3 Dec, 12:30 to 13:00');
});
