// The owner's pages for Alex, a made-up person. Their state was made by the real code (scripts/make-demo.mjs) and lives
// in this tab: what the pages change stays here. The words are the real model's, through /demo/* and the example
// replicas' /e/<slug>/ask, from Alex's facts and what was added in this tab; when it cannot answer, the page says so.
import { MACHINE, MADE_AT, SAVES, STATE } from './demo-state.js';
import { spanIn } from './meeting.js';
import { readPeople } from './page-replicas.js';
import { button, h, thinking, toast, toastMore } from './ui.js';

const FIRST = '0'.repeat(64);
// What the demo's model takes with each message (src/demo-talk.js): Alex's facts and twelve more, and the last eight
// messages of six hundred characters.
const ADDED_FACTS = 12;
const FACT_CHARS = 160;
const TURNS = 8;
const TURN_CHARS = 600;
// Acts close together share the save point made before the first (src/machine.js).
const SAVE_WINDOW_MS = 10 * 60_000;
// A line said after the page's own toast belongs to that toast only, not to one long after.
const LATER_MS = 10_000;
const BUSY = 'That is a lot of questions for the demo just now. Try again in a few minutes.';
const DOWN = 'The model did not answer just now. Try again in a minute.';
// A time as the server writes it: 2026-11-26T06:55:00.000Z
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
// An example's slug, as in /e/<slug>: lower-case letters, digits and dashes.
const SLUG = /^[a-z0-9-]{1,40}$/;
// The gate's record of a choice, "approved github.comment for": it is about no one, so the model is not sent it.
const CHOICE = /^(approved|declined) \S+ for$/;
// The part of a held act the owner may rewrite, as src/abilities.js names it.
const WORDS = { 'github.comment': 'body', 'slack.post': 'message', 'mail.reply': 'body', 'memory.keep': 'object', 'meeting.plan': 'about', 'meeting.set': 'about', answer: 'reply', 'note.leave': 'note' };
// The line a receipt keeps where the page shows the owner more (src/abilities.js: `what` beside `shown`).
const RECEIPT_LINE = { 'memory.keep': 'keep a fact an agent learned about you', 'meeting.set': 'set a meeting' };

// Alex's day ended three minutes ago, whenever the page is opened. src/demo-talk.js moves its times the same way.
const moved = Date.now() - new Date(MADE_AT).getTime() - 3 * 60_000;
const shift = (value) => JSON.parse(JSON.stringify(value), (_, v) => (typeof v === 'string' && TIME.test(v) ? new Date(new Date(v).getTime() + moved).toISOString() : v));
const state = shift(STATE);
const machine = shift(MACHINE);
const { points } = shift(SAVES);
const ALEX_HOST = new URL(MACHINE.url).host;
// Which facts are Alex's, as the demo's model has them; any other fact in this tab was added here.
const ALEX_ALL = new Set([...STATE.memory.facts, ...STATE.open].map((f) => f.id));
const ALEX_OPEN = new Set(STATE.open.map((f) => f.id));
let kept = state.memory.facts;
let talk = [];
let lastBefore = null;
let later = { lines: [], until: 0 };
const threads = new Map();

const now = () => new Date().toISOString();
const hex = async (text) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), (byte) => byte.toString(16).padStart(2, '0')).join('');
const sealed = async (r, prev) => ({ ...r, prev, hash: await hex(JSON.stringify([r.n, r.at, r.kind, r.detail, prev])) });
const plain = ({ subject, relation, object }) => ({ subject: subject.slice(0, FACT_CHARS), relation: relation.slice(0, FACT_CHARS), object: object.slice(0, FACT_CHARS) });
const sayLater = (line) => { later = { lines: [...(Date.now() < later.until ? later.lines : []), line], until: Date.now() + LATER_MS }; };

class NotHere extends Error {}

// The times moved, so the chain is made again over them, the same way the server makes it.
async function rechain() {
  const list = [];
  for (const r of [...state.receipts.last].reverse()) list.unshift(await sealed(r, list[0]?.hash ?? FIRST));
  state.receipts.last = list;
}
const ready = rechain();

async function receipt(kind, detail) {
  const { last } = state.receipts;
  last.unshift(await sealed({ n: last[0].n + 1, at: now(), kind, detail }, last[0].hash));
  state.receipts.count += 1;
}

// As graph.js keeps them: the same fact again is counted, not added twice.
function learn({ subject, relation, object, source, from }) {
  const key = (f) => [f.subject, f.relation, f.object].join('\n').toLowerCase();
  const same = [...kept, ...state.open].find((f) => key(f) === key({ subject, relation, object }) && f.source === source);
  if (same) return Object.assign(same, { times: same.times + 1, last: now() });
  const fact = { id: crypto.randomUUID(), subject, relation, object, source, ...(from && { from }), times: 1, at: now(), last: now() };
  kept.push(fact);
  return fact;
}

// What the demo's model may hear: Alex's facts in the list, and of the rest the newest that it takes.
function factsOf(list, alex) {
  const facts = list.filter((f) => !CHOICE.test(f.relation));
  return [...facts.filter((f) => alex.has(f.id)), ...facts.filter((f) => !alex.has(f.id)).slice(-ADDED_FACTS)].map(plain);
}
const known = () => factsOf(state.memory.unlocked ? [...kept, ...state.open] : state.open, ALEX_ALL);

/* ---------- the gate, as the replica keeps it ---------- */

// policy.js's decide: a rule naming the actor first, then the longer pattern, then the stricter effect.
const STRICTNESS = { allow: 0, ask: 1, deny: 2 };
const covers = (pattern, action) => pattern === '*' || pattern === action || (pattern.endsWith('.*') && action.startsWith(pattern.slice(0, -1)));
function decide({ action, actor }) {
  const today = now().slice(0, 10);
  const usedToday = state.receipts.last.filter((r) => r.kind === 'done' && r.at.startsWith(today) && r.detail.action === action && r.detail.actor === actor).length;
  const [rule] = state.rules.filter((r) => covers(r.action, action) && (r.actor === undefined || r.actor === actor))
    .sort((a, b) => (b.actor !== undefined) - (a.actor !== undefined) || b.action.length - a.action.length || STRICTNESS[b.effect] - STRICTNESS[a.effect]);
  if (!rule) return { effect: 'ask', why: 'no rule covers this' };
  if (rule.effect === 'allow' && rule.perDay !== undefined && usedToday >= rule.perDay) return { effect: 'ask', why: `over the limit of ${rule.perDay} a day` };
  return { effect: rule.effect, why: `rule for ${rule.action}${rule.actor ? ` by ${rule.actor}` : ''}` };
}

// gate.js's request: refused, held for the owner, or done, each with its receipt. `shown` is what the owner reads where
// the receipt's line says less.
async function request({ actor, action, params, what, about, shown = what }) {
  const detail = { actor, action, what, words: await hex(JSON.stringify(params)) };
  const { effect, why } = decide({ action, actor });
  if (effect === 'deny') {
    await receipt('refused', { ...detail, why });
    return { state: 'refused', what, why };
  }
  if (effect === 'ask') {
    const held = { id: crypto.randomUUID(), actor, action, params, why, ...(about && { about }), state: 'waiting', at: now(), what: shown, words: params[WORDS[action]] ?? '' };
    state.held = [...state.held, held];
    await receipt('held', { id: held.id, ...detail, why });
    return { id: held.id, state: 'held', what, why };
  }
  await receipt('done', { ...detail, why });
  return { state: 'done', what, why };
}

function take(id) {
  const held = state.held.find((r) => r.id === id);
  if (!held) throw new NotHere('no such request');
  state.held = state.held.filter((r) => r !== held);
  return held;
}

// The gate learns from each of the owner's choices, while the memory is open.
async function choose(choice, held) {
  if (!state.memory.unlocked) return receipt('not learned', { id: held.id, why: 'the memory is locked' });
  return learn({ subject: 'owner', relation: `${choice} ${held.action} for`, object: held.actor, source: choice === 'approved' ? 'approval' : 'decline' });
}

async function savePoint(comment) {
  const point = { id: `v${points.length + 1}`, at: now(), comment, auto: false };
  points.unshift(point);
  return point;
}

// Before what leaves on the owner's yes, the whole computer is saved, unless it was saved for another yes just now.
async function saveBefore(what) {
  if (!lastBefore || Date.now() - lastBefore.time > SAVE_WINDOW_MS) lastBefore = { time: Date.now(), point: await savePoint(`Before: ${what}`) };
  await receipt('saved', { id: lastBefore.point.id, comment: lastBefore.point.comment });
  return lastBefore.point;
}

/* ---------- the real model ---------- */

async function ask(path, body) {
  let response;
  try {
    response = await toServer(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch (error) {
    throw new NotHere(DOWN, { cause: error });
  }
  if (response.status === 429) throw new NotHere(BUSY);
  if (response.status >= 500) throw new NotHere(DOWN);
  let answer;
  try {
    answer = await response.json();
  } catch (error) {
    throw new NotHere(DOWN, { cause: error });
  }
  if (!response.ok) throw new NotHere(answer.error ?? DOWN);
  return answer;
}

const said = (from, text) => { talk = [...talk, { from, text: text.slice(0, TURN_CHARS) }].slice(-TURNS); };

// What the owner changed in a draft says how they write. The words have left by then, so a model that cannot answer
// costs the lesson and nothing else.
async function lessons(before, after) {
  try {
    const { habits } = await ask('/demo/learn', { before, after });
    return habits.map((object) => learn({ subject: 'owner', relation: 'when writing', object, source: 'approval' }));
  } catch (error) {
    if (!(error instanceof NotHere)) throw error;
    sayLater(`Nothing learned from your change: ${error.message}`);
    return [];
  }
}

/* ---------- what a visitor sees, in the Public page's preview ---------- */

const visit = { thread: [], isWaiting: false };
const visitThread = h('div', { class: 'demo-visit-thread', 'aria-live': 'polite' });
const visitBox = h('input', { type: 'text', maxlength: 600, value: 'What does Alex work on?', placeholder: 'Ask as a visitor would', 'aria-label': 'Ask as a visitor would' });
const visitSend = button('Ask', { look: 'main', type: 'submit' });
const visitEl = h('div', { class: 'demo-visit' }, visitThread,
  h('form', { class: 'demo-visit-ask', onsubmit: (event) => {
    event.preventDefault();
    const text = visitBox.value.trim();
    if (!text || visit.isWaiting) return;
    visitBox.value = '';
    askAsVisitor(text).catch((error) => toast(error.message, true));
  } }, visitBox, visitSend));

function showVisit() {
  visitThread.replaceChildren(...visit.thread.map((m) => h('p', { class: m.from === 'them' ? 'bubble' : m.from === 'replica' ? 'demo-visit-reply' : 'demo-visit-note' }, m.text)),
    visit.isWaiting ? thinking('Answering') : '');
  visitSend.disabled = visit.isWaiting;
}

async function askAsVisitor(text) {
  const history = visit.thread.filter((m) => m.from !== 'note').slice(-TURNS).map((m) => ({ from: m.from, text: m.text.slice(0, TURN_CHARS) }));
  visit.thread.push({ from: 'them', text });
  visit.isWaiting = true;
  showVisit();
  try {
    const answer = await ask('/demo/visitor', { text, facts: factsOf(state.open, ALEX_OPEN), history });
    const done = await request({ actor: 'visitor', action: 'answer', params: { thread: 'preview', reply: answer.reply }, what: 'answer a message', about: `A visitor whose name is not checked: ${text}` });
    if (done.state === 'done') visit.thread.push({ from: 'replica', text: answer.reply });
    else visit.thread.push({ from: 'note', text: done.state === 'held' ? 'Your rules hold this answer: it waits for your yes in Needs you.' : `Your rules turned this answer away (${done.why}).` });
    if (answer.note && done.state === 'done') await leaveNote(answer.note);
  } catch (error) {
    if (!(error instanceof NotHere)) throw error;
    visit.thread.pop();
    visitBox.value = text;
    toast(error.message, true);
  } finally {
    visit.isWaiting = false;
    showVisit();
  }
}

async function leaveNote(note) {
  const done = await request({ actor: 'visitor', action: 'note.leave', params: { note }, what: 'leave a note for the owner' });
  if (done.state === 'done') state.notes = [{ at: now(), from: 'visitor', note }, ...state.notes];
  visit.thread.push({ from: 'note', text: done.state === 'done' ? 'It left you a note in Needs you.' : 'Your rules kept it from leaving a note.' });
}

// The Public page draws a still preview of the replica this demo runs on; in the demo it is Alex's and takes questions.
function drawVisit() {
  const preview = document.querySelector('.page-public .pre-in');
  if (!preview) return;
  preview.querySelector('.bubble')?.remove();
  preview.append(visitEl);
  showVisit();
  // That link opens the public page of the replica this demo runs on, which is not Alex's.
  document.querySelector('.page-public .pre-side > a[href="/"]')?.remove();
}

// What the pages copy is made from this tab's address too, so it is retargeted the same way.
if (navigator.clipboard) {
  const write = navigator.clipboard.writeText.bind(navigator.clipboard);
  navigator.clipboard.writeText = (text) => write(String(text).replaceAll(location.host, ALEX_HOST));
}

// Addresses the pages make from this tab's own (invite links, the GitHub hook, the agents' door) are Alex's machine's.
function retarget(root) {
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walk.nextNode(); node; node = walk.nextNode()) if (node.data.includes(location.host)) node.data = node.data.replaceAll(location.host, ALEX_HOST);
}

// What a draft from the demo's model asks the gate for, named as src/abilities.js names it.
function asked(draft) {
  if (draft.channel) return { action: 'slack.post', params: { channel: draft.channel, message: draft.words }, what: `post to ${draft.channel} on Slack` };
  return { action: 'github.comment', params: { repo: draft.repo, issue: draft.issue, body: draft.words }, what: `reply on ${draft.repo}#${draft.issue}` };
}

// meetings.js's plan. The search runs under the rule for "meeting.plan"; the two made-up weeks are compared on the
// server by the code a real replica runs, and the time both have asks under the rule for "meeting.set".
async function planMeeting({ with: to, name, about, minutes }) {
  const planned = await request({ actor: 'owner', action: 'meeting.plan', params: { with: to, about, minutes }, what: `find a time with ${name}` });
  if (planned.state !== 'done') return [planned];
  const found = await ask('/demo/meet', { with: to, about, minutes, set: state.meetings.map((m) => ({ start: m.start, minutes: m.minutes })) });
  if (!found.start) return [planned, { state: 'refused', what: 'set a meeting', why: found.isClosed ? `${name}'s replica did not say which times suit` : 'no time in the week ahead suits both' }];
  const params = { with: to, name, about, start: found.start, minutes, offered: found.offered, yes: found.yes };
  const set = await request({ actor: 'owner', action: 'meeting.set', params, what: 'set a meeting', shown: `Meeting with ${name}, ${spanIn(found.start, minutes, state.settings.timeZone)}`, about: `${name}'s replica said yes to this time` });
  if (set.state === 'done') keepMeeting(params);
  return [planned, set];
}

function keepMeeting({ name, about, start, minutes }) {
  state.meetings = [...state.meetings, { start, minutes, with: name, about, at: now() }].sort((a, b) => a.start.localeCompare(b.start));
}

/* ---------- the routes the pages call ---------- */

const upNow = () => Math.round((Date.now() - new Date(machine.sleep.awakeSince).getTime()) / 1000);

const HANDLERS = {
  '/owner/state': () => ({ ...state, awake: { ...state.awake, up: upNow() }, memory: { ...state.memory, facts: state.memory.unlocked ? kept : null } }),
  '/owner/machine': () => ({ ...machine, up: upNow(), saves: { count: points.length, last: points[0] } }),
  '/owner/saves': () => ({ available: true, points }),
  '/owner/save': async ({ comment }) => {
    const point = await savePoint(comment);
    await receipt('saved', { id: point.id, comment });
    return point;
  },
  '/owner/chat': async ({ text }) => {
    const answer = await ask('/demo/chat', { text, facts: known(), history: talk });
    said('them', text);
    said('replica', answer.reply);
    const { draft } = answer;
    const did = draft ? [await request({ actor: 'owner', ...asked(draft) })] : [];
    if (answer.meet) did.push(...await planMeeting(answer.meet));
    const learned = state.memory.unlocked ? (answer.remember ?? []).map((fact) => learn({ ...fact, source: 'owner' })) : [];
    return { reply: answer.reply, did, learned };
  },
  '/owner/dinner': async ({ question }) => {
    const { selves } = await ask('/demo/dinner', { question, facts: factsOf(state.open, ALEX_OPEN) });
    return { selves: selves.map((self) => ({ ...self, at: points.find((p) => p.id === self.id)?.at ?? self.at })) };
  },
  '/owner/ask-replica': async ({ to, question }) => {
    if (!SLUG.test(String(to))) throw new NotHere('In this demo only the examples answer');
    const what = `ask the example replica ${to}`;
    const detail = { actor: 'owner', action: 'replica.ask', what, words: await hex(JSON.stringify({ to, question })) };
    const { effect, why } = decide({ action: 'replica.ask', actor: 'owner' });
    if (effect === 'deny') {
      await receipt('refused', { ...detail, why });
      throw new NotHere(why);
    }
    const answer = await ask(`/e/${to}/ask`, { text: question, ...(threads.has(to) && { thread: threads.get(to) }) });
    threads.set(to, answer.thread);
    const reply = answer.messages?.at(-1);
    if (answer.state !== 'done' || reply?.from !== 'replica') throw new NotHere(`${to}'s rules keep that question for its owner`);
    await receipt('done', { ...detail, why: 'asked by the owner on their page' });
    return { reply: reply.text };
  },
  '/owner/approve': async ({ id, words = null }) => {
    const held = state.held.find((r) => r.id === id);
    if (!held) throw new NotHere('no such request');
    if (held.action === 'memory.keep' && !state.memory.unlocked) throw new NotHere('open your memory first: the fact is kept there');
    const what = RECEIPT_LINE[held.action] ?? held.what;
    const point = await saveBefore(what);
    take(id);
    const isChanged = words !== null && words.trim() !== held.words.trim();
    const params = isChanged ? { ...held.params, [WORDS[held.action]]: words } : held.params;
    await choose('approved', held);
    if (held.action === 'memory.keep') learn({ ...params, source: 'approval', from: held.actor });
    if (held.action === 'meeting.set') keepMeeting(params);
    if (held.params.thread === 'preview') visit.thread.push({ from: 'replica', text: params.reply });
    await receipt('done', { id, actor: held.actor, action: held.action, what, words: await hex(JSON.stringify(params)), why: isChanged ? 'changed and approved by the owner' : 'approved by the owner' });
    sayLater(`Its computer was saved first, as ${point.id}.`);
    const learned = isChanged && state.memory.unlocked ? await lessons(held.words, words) : [];
    return { state: 'done', learned };
  },
  '/owner/decline': async ({ id }) => {
    const held = take(id);
    await choose('declined', held);
    await receipt('declined', { id, actor: held.actor, action: held.action });
    sayLater('Nothing was sent, and a receipt says so.');
  },
  '/owner/rules': async ({ rules }) => {
    state.rules = rules.map(({ action, actor, effect, perDay }) => ({ action, effect, ...(actor && { actor }), ...(perDay && { perDay }) }));
    await receipt('rules', { rules: state.rules });
  },
  '/owner/learn': (fact) => {
    const clean = Object.fromEntries(['subject', 'relation', 'object'].map((part) => [part, String(fact[part] ?? '').trim()]));
    if (Object.values(clean).some((part) => !part || part.length > FACT_CHARS)) throw new NotHere(`each part of a fact is 1 to ${FACT_CHARS} characters`);
    return learn({ ...clean, source: 'owner' });
  },
  '/owner/forget': async ({ id }) => {
    kept = kept.filter((f) => f.id !== id);
    state.open = state.open.filter((f) => f.id !== id);
    await receipt('forgot a fact', { id });
  },
  '/owner/open': async ({ id, open }) => {
    const fact = [...kept, ...state.open].find((f) => f.id === id);
    kept = [...kept.filter((f) => f !== fact), ...(open ? [] : [fact])];
    state.open = [...state.open.filter((f) => f !== fact), ...(open ? [fact] : [])];
    await receipt(open ? 'opened a fact' : 'closed a fact', { id });
  },
  '/owner/invite': ({ name }) => {
    const clean = String(name ?? '').trim().slice(0, 60);
    // Names the gate already uses for someone else, as agent.js turns them away.
    if (!clean || /^(owner|visitor|reminder|github:.*)$/i.test(clean) || state.people.some((p) => p.name === clean)) throw new NotHere('a new name is needed');
    state.people = [...state.people, { name: clean, at: now() }];
    return { key: 'made-up-alex-link-it-opens-nothing' };
  },
  '/owner/uninvite': async ({ name }) => {
    state.people = state.people.filter((p) => p.name !== name);
    await receipt('uninvited', { name });
  },
  // Alex lives in Lisbon whoever is looking: the made-up weeks two replicas compare are counted there on the server,
  // so the page must say its times on the same clock.
  '/owner/settings': ({ timeZone, ...changes }) => {
    Object.assign(state.settings, changes);
    if ('awake' in changes) state.awake.held = changes.awake;
  },
  '/owner/unpair': () => { Object.assign(state.settings, { telegramPaired: false, askOn: 'web' }); },
  '/owner/note-done': ({ at }) => { state.notes = state.notes.filter((n) => n.at !== at); },
  '/owner/lock': () => {
    state.memory = { unlocked: false, until: null };
    talk = [];
  },
  '/owner/connect-agent': async ({ name }) => {
    const helper = { id: crypto.randomUUID().slice(0, 12), name, at: now() };
    state.helpers = [...state.helpers, helper];
    await receipt('agent connected', { name });
    return { ...helper, key: 'pdr_this-is-a-demo-key-it-opens-nothing' };
  },
  '/owner/disconnect-agent': async ({ id }) => {
    const helper = state.helpers.find((one) => one.id === id);
    state.helpers = state.helpers.filter((one) => one !== helper);
    if (helper) await receipt('agent disconnected', { name: helper.name });
  },
  '/owner/challenge': () => { throw new NotHere('A made-up person has no passkey. Reload the page to start over'); },
  '/owner/sign-out': () => {
    location.reload();
    return new Promise(() => {});
  },
};

const toServer = globalThis.fetch;
globalThis.fetch = async (path, options) => {
  const { pathname } = new URL(path, location.href);
  if (!pathname.startsWith('/owner/')) return toServer(path, options);
  await ready;
  try {
    if (!Object.hasOwn(HANDLERS, pathname)) throw new NotHere('Not in this demo. A replica of your own does it');
    return Response.json((await HANDLERS[pathname](options?.body ? JSON.parse(options.body) : {})) ?? {});
  } catch (error) {
    if (!(error instanceof NotHere)) throw error;
    return Response.json({ error: error.message }, { status: 400 });
  }
};

// The pages say "Done" or "Declined"; what the machine did besides is said after it.
new MutationObserver(() => {
  const shown = document.getElementById('toast');
  if (!later.lines.length || shown.hidden || shown.classList.contains('toast-bad')) return;
  const { lines, until } = later;
  later = { lines: [], until: 0 };
  if (Date.now() < until) toastMore(lines.join(' '));
}).observe(document.getElementById('toast'), { childList: true });
new MutationObserver(() => {
  drawVisit();
  retarget(document.getElementById('page'));
}).observe(document.getElementById('page'), { childList: true });

// The examples' faces load before anyone opens Other replicas.
readPeople();
document.getElementById('again').addEventListener('click', () => location.reload());
