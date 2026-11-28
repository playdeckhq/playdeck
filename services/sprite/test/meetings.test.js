import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toolCall, world } from './helpers.js';

const FRIEND = 'https://friend.sprites.app';
const ALEX_HOURS = { days: [1, 2, 3, 4, 5], from: '11:00', to: '17:00', not: [] };
const LENA_HOURS = { days: [1, 2, 3, 4, 5], from: '09:00', to: '16:00', not: [{ day: 3, from: '09:00', to: '16:00' }] };
// The clock of world() stands at Wednesday 25 November 2026, 10:00 UTC. Lena's Wednesday is never free, so the first
// time both have is Thursday at 11:00 in Lisbon.
const THURSDAY = '2026-11-26T11:00:00.000Z';
const ALLOW_ANSWERS = { action: 'meeting.answer', effect: 'allow', perDay: 50 };

// Alex's replica and Lena's, each a machine of its own. Alex's reaches Lena's only by POST to her /meet.
function two({ lenaRules = [ALLOW_ANSWERS], mail, model } = {}) {
  const lena = world();
  lena.enroll();
  lena.agent.owner.record.name = 'Lena';
  lena.agent.config.set({ door: true, timeZone: 'Europe/Berlin', meetHours: LENA_HOURS });
  lena.agent.gate.setRules(lenaRules);
  const sent = [];
  const fetchImpl = async (address, { body }) => {
    sent.push({ address, body: JSON.parse(body) });
    return Response.json(await lena.agent.meet(JSON.parse(body)));
  };
  const alex = world({ fetchImpl, mail, model });
  alex.enroll();
  alex.agent.config.set({ peers: [FRIEND], timeZone: 'Europe/Lisbon', meetHours: ALEX_HOURS });
  const plan = () => alex.agent.gate.byOwner({ action: 'meeting.plan', params: alex.agent.abilities['meeting.plan'].check({ with: FRIEND, about: 'the December issue', minutes: 30 }) });
  const waiting = (w) => w.agent.gate.held().filter((r) => r.state === 'waiting');
  return { alex, lena, sent, plan, waiting };
}

test('two replicas find the first time both owners have, and each owner says yes on their own side', async () => {
  const { alex, lena, sent, plan, waiting } = two();
  const found = await plan();
  assert.deepEqual(found, { state: 'done', result: 'Thu 26 Nov, 11:00 to 11:30 suits both. It waits for the owner\'s yes before it is set.' });
  // Only times left Alex's machine: who asks, what for, how long, and the offered starts.
  assert.equal(sent[0].address, `${FRIEND}/meet`);
  assert.deepEqual(Object.keys(sent[0].body).sort(), ['about', 'from', 'minutes', 'slots']);
  assert.ok(sent[0].body.slots.length > 6 && sent[0].body.slots.length <= 30);

  const [held] = waiting(alex);
  assert.equal(held.action, 'meeting.set');
  assert.equal(held.params.start, THURSDAY);
  assert.ok(held.params.yes.includes(THURSDAY) && held.params.yes.every((time) => held.params.offered.includes(time)));
  assert.ok(held.params.yes.every((time) => !time.startsWith('2026-11-25')), 'none of Lena\'s Wednesday');
  assert.equal(alex.agent.meetings.ahead().length, 0, 'nothing is set before the yes');

  const done = await alex.agent.approve(held.id);
  assert.equal(done.state, 'done');
  assert.match(done.result, /^set; friend\.sprites\.app's replica asks its owner$/);
  assert.deepEqual(alex.agent.meetings.ahead().map(({ start, minutes, with: who }) => ({ start, minutes, who })), [{ start: THURSDAY, minutes: 30, who: 'friend.sprites.app' }]);

  // Lena's side: the time Alex took waits for her yes, said as what it is, a claim.
  const [theirs] = waiting(lena);
  assert.equal(theirs.action, 'meeting.set');
  assert.deepEqual({ start: theirs.params.start, name: theirs.params.name, with: theirs.params.with }, { start: THURSDAY, name: 'Alex', with: null });
  assert.equal(theirs.about, 'A replica that says it speaks for Alex asks for this time');
  assert.equal((await lena.agent.approve(theirs.id)).state, 'done');
  assert.equal(lena.agent.meetings.ahead()[0].start, THURSDAY);
});

test('a time that is set is not found a second time', async () => {
  const { alex, plan, waiting } = two();
  await plan();
  await alex.agent.approve(waiting(alex)[0].id);
  await plan();
  assert.equal(waiting(alex)[0].params.start, '2026-11-26T11:30:00.000Z');
});

test('an owner who made no rule for it is not asked, and hears nothing: the door for times is closed', async () => {
  const { alex, lena, plan, waiting } = two({ lenaRules: [] });
  assert.match((await plan()).result, /did not say which times suit/);
  assert.equal(waiting(alex).length, 0);
  assert.equal(waiting(lena).length, 0);
  assert.deepEqual(await lena.agent.meet({ from: 'Alex', about: 'x', minutes: 30, slots: [THURSDAY], pick: THURSDAY }), { state: 'closed' });
});

test('a time named from outside is taken only if it suits, and only a few may wait', async () => {
  const { lena, waiting } = two();
  const ask = (pick) => lena.agent.meet({ from: 'Mallory', about: 'a chat', minutes: 30, slots: [pick], pick });
  assert.deepEqual(await ask('2026-11-25T12:00:00.000Z'), { state: 'refused' }, 'her Wednesday is never free');
  assert.deepEqual(await ask('2026-11-26T03:00:00.000Z'), { state: 'refused' }, 'outside her hours');
  assert.deepEqual(await ask(THURSDAY), { state: 'held' });
  assert.deepEqual(await ask(THURSDAY), { state: 'held' }, 'the same again adds nothing');
  assert.equal(waiting(lena).length, 1);
  for (const hour of ['09', '10', '12', '13']) assert.deepEqual(await ask(`2026-11-26T${hour}:00:00.000Z`), { state: 'held' });
  assert.deepEqual(await ask('2026-11-26T14:00:00.000Z'), { state: 'refused' }, 'five wait already');
  await assert.rejects(lena.agent.meet({ from: 'Mallory', about: 'x', minutes: 30, slots: ['soon'] }), /each written like/);
});

test('with Google Calendar connected, what is busy there is not offered and the meeting is added on the yes', async () => {
  const tools = [];
  const mail = (slug, body) => {
    tools.push({ slug, ...body });
    if (slug === 'GOOGLECALENDAR_FREE_BUSY_QUERY') return { successful: true, data: { calendars: { primary: { busy: [{ start: '2026-11-26T11:00:00Z', end: '2026-11-26T12:00:00Z' }] } } } };
    return { successful: true, data: {} };
  };
  const { alex, plan, waiting } = two({ mail });
  alex.agent.config.set({ calendarAccount: 'ca_calendar1' });
  await plan();
  const [held] = waiting(alex);
  assert.equal(held.params.start, '2026-11-26T12:00:00.000Z', 'the hour the calendar has taken is passed over');
  assert.deepEqual(tools[0].arguments.items, ['primary']);
  const done = await alex.agent.approve(held.id);
  assert.match(done.result, /it is in your calendar$/);
  const made = tools.find((t) => t.slug === 'GOOGLECALENDAR_CREATE_EVENT');
  assert.equal(made.connected_account_id, 'ca_calendar1');
  assert.deepEqual(made.arguments, { calendar_id: 'primary', summary: 'friend.sprites.app: the December issue', start_datetime: '2026-11-26T12:00:00', timezone: 'UTC', event_duration_hour: 0, event_duration_minutes: 30, send_updates: 'none', create_meeting_room: false });
});

test('a calendar that cannot be read stops the search: no time is offered blind', async () => {
  const { alex, sent, plan } = two({ mail: () => ({ successful: true, data: { something: 'else' } }) });
  alex.agent.config.set({ calendarAccount: 'ca_calendar1' });
  const done = await plan();
  assert.deepEqual(done, { state: 'failed', why: 'Google Calendar did not say when you are busy' });
  assert.equal(sent.length, 0);
});

test('asked in the talk, the time found waits on the page and the talk shows it', async () => {
  let turn = 0;
  const model = () => {
    turn += 1;
    return turn === 1 ? toolCall('meeting_plan', { with: FRIEND, about: 'the December issue', minutes: 30 }) : { content: 'I asked their replica. The time waits for your yes.' };
  };
  const { alex, waiting } = two({ model });
  alex.agent.gate.setRules([{ action: 'meeting.plan', effect: 'allow', perDay: 10 }]);
  const { reply, did } = await alex.agent.talk('Find half an hour with my friend about the December issue');
  assert.equal(reply, 'I asked their replica. The time waits for your yes.');
  assert.deepEqual(did.map((d) => [d.action, d.state]), [['meeting.plan', 'done'], ['meeting.set', 'held']]);
  assert.equal(did[1].id, waiting(alex)[0].id);
});
