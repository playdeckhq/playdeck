// Writes public/demo-state.js: what the owner's pages get for Alex, the made-up person of /demo, made by the real code
// from src/demo/alex.json, so the demo cannot show a state the replica could not be in. The demo's model answers
// (src/demo-talk.js) read the same file. Run again whenever it, or the shape of what the server sends, changes.
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Agent } from '../src/agent.js';
import { ALEX } from '../src/demo-talk.js';
import { Machine } from '../src/machine.js';
import { addressOf } from '../src/mail.js';
import { makeServer } from '../src/server.js';
import { ORIGIN, RP_ID, device } from '../test/helpers.js';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const COMPUTER = { name: 'alex-replica', url: 'https://alex-replica-k3x9.sprites.app' };
const START = ALEX.saves[0].at;
const RULES = [
  { action: 'answer', effect: 'allow', perDay: 40 }, { action: 'note.leave', effect: 'allow' }, { action: 'reminder.set', effect: 'allow' }, { action: 'mail.find', effect: 'allow', perDay: 100 },
  { action: 'github.comment', actor: 'github:jonas-k', effect: 'allow', perDay: 5 }, { action: 'slack.post', effect: 'deny' },
];
// Later Alex let it draft posts for Slack again: each one waits for a yes. And with the calendar connected it may look
// for a time with another replica and say which times suit; the time found still waits.
const RULES_LATER = [
  ...RULES.map((rule) => (rule.action === 'slack.post' ? { ...rule, effect: 'ask' } : rule)),
  { action: 'meeting.plan', effect: 'allow', perDay: 10 }, { action: 'meeting.answer', effect: 'allow', perDay: 20 }, { action: 'meeting.set', effect: 'ask' },
  { action: 'notion.find', effect: 'allow', perDay: 30 }, { action: 'drive.find', effect: 'allow', perDay: 30 },
];
// When Alex told the replica each fact that came from no profile, by its object.
const TOLD_AT = {
  'a made-up person: this replica is an example, to show how a replica answers': '2026-11-18T10:17:00',
  '11:00': '2026-11-19T09:12:00',
  Northwind: '2026-11-21T10:10:00',
  email: '2026-11-21T10:10:30',
  'the tide tables in acme/site': '2026-11-22T10:04:00',
  Fieldnotes: '2026-11-23T20:31:00',
  'tide 2.0, with the tides of any port': '2026-11-24T09:00:00',
  'from 4 to 8 December': '2026-11-25T17:00:00',
  'a note on this page, or by email': '2026-11-25T17:00:30',
};
// Gaps in its heartbeat: before Alex kept it awake it slept when idle, after that only to restart.
const SLEEPS = [
  ['11-18T13:10', '11-18T15:45'], ['11-18T21:30', '11-19T08:10'], ['11-19T12:00', '11-19T14:15'], ['11-19T22:40', '11-20T07:55'],
  ['11-20T11:30', '11-20T13:05'], ['11-20T16:20', '11-20T16:21'], ['11-20T23:10', '11-21T08:30'], ['11-21T13:20', '11-21T15:00'],
  ['11-21T22:00', '11-22T09:35'], ['11-22T14:30', '11-22T16:10'], ['11-22T23:45', '11-23T08:20'],
  ['11-25T11:59:12', '11-25T12:00:20'], ['11-25T16:40:00', '11-25T16:41:10'],
].map(([from, to]) => ({ from: new Date(`2026-${from}Z`).toISOString(), to: new Date(`2026-${to}Z`).toISOString() }));
const AWAKE_SINCE = SLEEPS.at(-1).to;
// Strangers who wrote on its public page, and when.
const VISITORS = [
  ['11-21T16:30', 'What does Alex work on?'], ['11-22T17:05', 'Is the kit hard to build?'], ['11-23T09:12', 'Can I book a call with Alex?'], ['11-23T18:20', 'Which ports does the clock know?'],
  ['11-24T11:20', 'Do you ship to Canada?'], ['11-24T21:10', 'What is tide written in?'], ['11-25T13:40', 'Who are you?'], ['11-25T17:30', 'Is there a kit for schools?'],
  ['11-26T06:30', 'Will Alex be at Local-First Conf?'], ['11-26T07:10', 'How much is the kit?'],
];

const habits = ALEX.facts.filter((f) => f.source === 'approval').map((f) => f.object);
// Stands in for the model while the story is made. What it says reaches no page, only threads on a disk thrown away.
function model(body) {
  const prompt = body.messages[0].content;
  if (/habits of writing/.test(prompt)) return { content: JSON.stringify({ habits }) };
  if (/software agent working for your owner/.test(prompt)) return { content: 'Keep replies under five lines and ask for the version first.' };
  if (/You look after their mail/.test(prompt)) return { content: JSON.stringify({ reply: ALEX.mails.find((m) => body.messages[1].content.includes(m.subject)).reply, why: '' }) };
  return { content: 'Alex makes Tide, clocks that follow the sea. I can leave a note for them.' };
}

const connectors = [['custom_api', 'playdeck-model', 'model'], ['custom_api', 'playdeck-telegram', 'telegram'], ['github', 'GitHub', 'github'], ['apify', 'profile-reader', 'reader'], ['composio', 'mail', 'mail'], ['slack', 'Slack', 'slack'], ['notion', 'Notion', 'notion']]
  .map(([provider, name, baseUrl]) => ({ provider, name, baseUrl }));
const call = async (connector, path, { method = 'GET', body } = {}) => {
  if (connector.baseUrl === 'model') return Response.json({ choices: [{ message: model(body) }] });
  if (connector.baseUrl === 'github' && method === 'POST') return Response.json({ html_url: `https://github.com/acme/site/issues/${path.split('/')[5]}` });
  throw new Error(`nothing answers ${method} ${connector.baseUrl}${path} while the demo is made`);
};

const clock = { at: new Date(START) };
// The machine as sprite-env tells it, its save points kept here as they are made.
const points = [];
const machine = new Machine({
  run: async (command, args) => {
    const said = args.join(' ');
    if (said === 'info') return JSON.stringify({ sprite_name: COMPUTER.name, sprite_url: COMPUTER.url, version: VERSION });
    if (said === 'services list') return JSON.stringify([{ name: 'web', state: { status: 'running', started_at: AWAKE_SINCE, restart_count: 0 } }]);
    if (said === 'checkpoints list') return JSON.stringify([{ id: 'Current', create_time: clock.at.toISOString() }, ...points]);
    if (args[0] === 'checkpoints' && args[1] === 'create') {
      points.push({ id: `v${points.length + 1}`, create_time: clock.at.toISOString(), comment: args[3] ?? '', is_auto: false });
      return `Checkpoint ${points.at(-1).id} created successfully`;
    }
    throw new Error(`sprite-env ${said} is not in the demo`);
  },
});
machine.usage = async () => ({ disk: { total: 105_542_934_528, used: 3_412_066_304 }, memory: { total: 16_772_874_240, used: 2_919_235_584 }, load: [0.08, 0.05, 0.02], uptime: Math.round((clock.at - new Date(AWAKE_SINCE)) / 1000) });

// Ines Valcourt's example replica, as it once answered Alex.
const examples = { has: (slug) => slug === 'ines-valcourt', list: () => [], get: () => ({ ask: async () => ({ state: 'done', messages: [{ from: 'replica', text: 'I maintain wrenwire, a small HTTP client for JavaScript.' }] }) }) };
const awake = { held: false, problem: null, set: async (on) => { awake.held = on; } };
const dir = mkdtempSync(join(tmpdir(), 'demo-state-'));
const agent = new Agent({ dir, list: async () => connectors, call, awake, machine, examples, now: () => clock.at });
const key = Buffer.alloc(32, 7);
const passkey = device();
let token = null;

/* ---------- what happens, each at its time ---------- */

const story = [];
// Times in the story are UTC, and leave out the year when they start with the month ("11-25T09:10").
const on = (time, work) => story.push([new Date(`${/^\d\d-/.test(time) ? '2026-' : ''}${time}${time.endsWith('Z') ? '' : 'Z'}`).toISOString(), work]);
const madeAs = (point, id) => { if (point?.id !== id) throw new Error(`save point ${point?.id} was made where alex.json has ${id}`); };
const signIn = () => {
  token = agent.owner.signIn(passkey.answer(agent.owner.challenge()));
  agent.receipts.add('owner signed in', {});
  agent.unlock(key, 24);
};
const held = new Map();
const comment = (name, actor, issue, body, about) => async () => {
  const done = await agent.gate.request({ actor, action: 'github.comment', params: { repo: 'acme/site', issue, body }, about });
  held.set(name, done.id);
};
const issue = (number) => ALEX.issues.find((i) => i.issue === number);
const note = (words) => () => agent.gate.request({ actor: 'visitor', action: 'note.leave', params: { note: words } });
// GitHub's call to acme/tide's webhook, signed with the secret Alex pasted there. A call that ends a nap in SLEEPS
// thaws a process whose last beat was where the nap began, as a frozen Sprite's is. The look it starts is not run:
// nothing on GitHub answers while the demo is made.
let hookSecret = null;
const fromGitHub = (event, payload) => async () => {
  const nap = SLEEPS.find((s) => s.to === clock.at.toISOString());
  if (nap) {
    const last = agent.sleep.log.records.findLast((r) => r.beat);
    agent.sleep.log.rewrite([...agent.sleep.log.records.filter((r) => r.from), { beat: nap.from, started: agent.sleep.started, since: last?.since ?? START, began: last?.began ?? START }]);
  }
  const body = Buffer.from(JSON.stringify({ ...payload, repository: { full_name: 'acme/tide' } }));
  const headers = { 'content-type': 'application/json', 'x-github-event': event, 'x-hub-signature-256': `sha256=${createHmac('sha256', hookSecret).update(body).digest('hex')}` };
  const { value } = await agent.hook.deliver(Object.assign(Readable.from([body]), { headers }));
  if (!value.ok) throw new Error(`GitHub's ${event} call was let go: ${value.ignored}`);
};

// Each save point, the way it was made: its own daily one, one Alex asked for, or one with no receipt (Fly.io's own, a
// deploy's, or one whose receipt going back rolled away). The one before an approval comes with the approval.
for (const { id, at, comment: words, nightly, byOwner, approve } of ALEX.saves) {
  if (approve) continue;
  on(at, async () => {
    if (nightly) {
      const point = await agent.saves.nightly();
      madeAs(point, id);
      agent.receipts.add('saved', { id: point.id, comment: point.comment });
    } else madeAs(byOwner ? await agent.saveNow(words) : await machine.save(words), id);
  });
}

on('11-18T10:05', () => {
  const challenge = agent.owner.challenge();
  token = agent.owner.enroll({ code: readFileSync(join(dir, 'setup-code'), 'utf8').trim(), name: ALEX.name, origin: ORIGIN, rpId: RP_ID, made: passkey.make(challenge), challenge, wrapped: 'w' });
  agent.receipts.add('owner enrolled', { name: ALEX.name });
  agent.memory.enroll(key);
  agent.unlock(key, 24);
  agent.config.set({ about: ALEX.about, door: true, repos: ALEX.repos, watching: true, watchingSince: clock.at.toISOString(), timeZone: ALEX.timeZone, model: 'replica-model' });
});
for (const [time, from] of [['11-18T10:11', 'linkedin.com/in/alex-m'], ['11-18T10:13', 'github.com/alex'], ['11-18T10:14', 'x.com/alex'], ['11-18T10:15', 'alexmorgan.dev']]) {
  const found = ALEX.facts.filter((f) => f.from === from);
  on(time, () => {
    agent.receipts.add('read a profile', { what: from, found: found.length });
    agent.keepProfile({ from, facts: found.filter((f) => f.relation !== 'when writing').map(({ subject, relation, object }) => ({ subject, relation, object })), habits: found.filter((f) => f.relation === 'when writing').map((f) => f.object) });
  });
}
for (const { subject, relation, object, from, source } of ALEX.facts) {
  if (from || source) continue;
  if (!TOLD_AT[object]) throw new Error(`alex.json: when was "${object}" told?`);
  on(TOLD_AT[object], () => agent.mine.learn({ subject, relation, object, source: 'owner' }));
}
on('11-18T10:17:30', () => {
  agent.gate.setRules(RULES);
  agent.useMail('ca_Hq7xW2mPz9Lk');
  agent.config.set({ watchingMail: true, watchingMailSince: clock.at.toISOString() });
});
for (const { object, open } of ALEX.facts.filter((f) => f.open)) on(open, () => agent.setOpen(agent.mine.facts.find((f) => f.object === object).id, true));
// The memory is open for a day each time, and what it learns or opens needs it open.
['11-20T19:28', '11-22T10:01', '11-23T09:58', '11-24T12:58', '11-25T12:01', '11-26T07:50'].forEach((time) => on(time, signIn));
on('11-19T09:20', () => { hookSecret = agent.hook.make().secret; });
on('11-19T09:21', fromGitHub('ping', { zen: 'Keep it logically awesome.' }));
on('11-19T14:15', fromGitHub('issues', { action: 'opened', issue: { number: 12 } }));
on('11-20T13:05', fromGitHub('issue_comment', { action: 'created', issue: { number: 12 } }));
on('11-21T08:30', fromGitHub('issues', { action: 'opened', issue: { number: 14 } }));
on('11-22T09:35', fromGitHub('issue_comment', { action: 'created', issue: { number: 14 } }));
on('11-22T16:10', fromGitHub('issues', { action: 'opened', issue: { number: 15 } }));
on('11-21T10:12', () => agent.invite('Emma'));
on('11-22T10:02', () => agent.invite('Jonas'));
on('11-23T10:30', async () => {
  agent.config.set({ awake: true });
  await agent.awake.set(true);
});
let cursor = null;
on('11-23T14:05', () => { cursor = agent.connectHelper('Cursor'); });
on('11-23T14:07', () => agent.helperAsks(agent.helperWith(cursor.key), 'How does Alex like replies on GitHub written?'));
on('11-23T16:40', comment('36', 'github:jonas-k', 36, 'It reads the nearest station by default. Set station in the config to pin one.', 'Pin a station: Can I choose which tide station it uses?'));
on('11-23T20:15', note('Lena from Fieldnotes would like ten minutes about the clock for their December issue. lena@fieldnotes.example'));
on('11-24T08:30', () => agent.askReplica('ines-valcourt', 'What are you working on?'));
on('11-24T12:40', comment('39', 'github:mira-lund', 39, 'Hello! Thank you so much for reporting this! Which version are you on? The night mode had a bug in 1.4.0.', 'Display flickers at night: The face flickers after 22:00, when night mode starts.'));
on(ALEX.saves.find((p) => p.approve).at, async () => {
  const done = await agent.approve(held.get('39'), 'Which version are you on? Night mode flickered in 1.4.0, and 1.4.1 fixes it. Thanks for the report.');
  if (done.state !== 'done' || done.learned.length !== habits.length) throw new Error(`the approval of #39 went ${done.state}, learning ${done.learned.length}`);
  madeAs(points.at(-1), ALEX.saves.find((p) => p.approve).id);
});
on('11-24T18:44', () => agent.gate.request({ actor: 'owner', action: 'slack.post', params: { channel: '#general', message: 'tide 1.4.1 is out, with the night mode fixed.' } }));
on('11-25T09:10', comment('42', 'github:quickcash-io', 42, 'Thanks, but Tide does not take promotions.', 'Partnership: We would like to promote our token in your README.'));
on('11-25T09:15', () => agent.decline(held.get('42')));
on('11-25T12:20', () => {
    agent.config.set({ calendarAccount: 'ca_Rm4tK8vNq2Ws', meetHours: ALEX.meetHours, lookInNotion: true, driveAccount: 'ca_Tn6yB3wLx8Qd' });
    agent.gate.setRules(RULES_LATER);
  });
// A mail that came in, as the mail watch hands it over: the reply goes to the address it came from.
for (const { thread, at, from, subject, text } of ALEX.mails) {
  on(at, async () => {
    const done = await agent.replica.draftMail({ thread, to: addressOf(from), from, subject, text });
    if (done.state !== 'held') throw new Error(`the reply to "${subject}" went ${done.state}, not to Alex for a yes`);
  });
}
// Going back restarts the machine, with its memory locked.
on('11-25T11:59:12', () => agent.lock());
on('11-25T19:40', comment('41', `github:${issue(41).by}`, 41, 'Which version are you on, and does it happen with the tide tables switched off? If you can, paste the lines around the first error.', `${issue(41).title}: ${issue(41).text}`));
on('11-25T21:15', note('Sam Ortiz asks whether the clock could show the tides for Porto too, and can test it on their own board.'));
on('11-25T22:15', () => agent.helperProposes(agent.helperWith(cursor.key), { subject: 'owner', relation: 'prefers', object: 'pnpm over npm' }));
on('11-25T23:05', comment('38', 'github:jonas-k', 38, 'Fixed in 1.4.2, which went out this morning.', 'Wrong tide after midnight: High tide shows a day late after 00:00.'));
on('11-26T06:12', note('Clara from Kestrel Makerspace asks if Tide sells the clock face alone, for a class of twelve.'));
on('11-26T06:48', comment('43', `github:${issue(43).by}`, 43, 'Thank you so much for the kind words! Yes, the kit ships to Norway and it takes about nine days.', `${issue(43).title}: ${issue(43).text}`));
for (const [time, text] of VISITORS) on(time, () => agent.ask({ text }));
on(ALEX.madeAt, () => {
  agent.watch.last = new Date(clock.at - 40_000).toISOString();
  agent.mailWatch.last = new Date(clock.at - 25_000).toISOString();
  agent.sleep.log.rewrite([...SLEEPS, { beat: clock.at.toISOString(), started: AWAKE_SINCE, since: AWAKE_SINCE, began: START }]);
  // Only now: with nobody behind the chat, an earlier draft would have left a receipt that it could not be told.
  agent.config.set({ telegramChat: 1, askOn: 'telegram' });
});

story.sort(([a], [b]) => a.localeCompare(b));
for (const [time, work] of story) {
  clock.at = new Date(time);
  await work();
}
if (agent.gate.held().filter((r) => r.state === 'waiting').length !== 3 + ALEX.mails.length) throw new Error('three drafts and a reply to each mail should wait for Alex');

/* ---------- what the pages get ---------- */

const server = makeServer(agent).listen(0, async () => {
  const get = (path) => new Promise((resolve, reject) => {
    request({ port: server.address().port, path, headers: { host: RP_ID, cookie: `__Host-owner=${token}` } }, (response) => {
      let text = '';
      response.on('data', (part) => { text += part; });
      response.on('end', () => (response.statusCode === 200 ? resolve(JSON.parse(text)) : reject(new Error(`${path}: ${text}`))));
    }).on('error', reject).end();
  });
  try {
    const [state, computer, saves] = [await get('/owner/state'), await get('/owner/machine'), await get('/owner/saves')];
    writeFileSync(new URL('../public/demo-state.js', import.meta.url), [
      '// Made by scripts/make-demo.mjs from src/demo/alex.json. A made-up person.',
      `export const MADE_AT = ${JSON.stringify(clock.at.toISOString())};`,
      `export const STATE = ${JSON.stringify(state)};`,
      `export const MACHINE = ${JSON.stringify(computer)};`,
      `export const SAVES = ${JSON.stringify(saves)};`,
      '',
    ].join('\n'));
  } finally {
    server.close();
  }
});
