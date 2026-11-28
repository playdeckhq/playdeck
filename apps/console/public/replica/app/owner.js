import { brand, onEnter, showGate, unlockForm } from './arrive.js';
import { drawApps } from './page-apps.js';
import { drawMachine } from './page-machine.js';
import { drawMemory } from './page-memory.js';
import { drawNeeds, waiting } from './page-needs.js';
import { drawPublic } from './page-public.js';
import { drawReceipts } from './page-receipts.js';
import { drawReplicas } from './page-replicas.js';
import { drawRules } from './page-rules.js';
import { drawSaves } from './page-saves.js';
import { drawToday, isTalking } from './page-today.js';
import { act, apps, by, load, receiptWords, set, store } from './store.js';
import { $, SignedOut, at, button, call, doing, grid, h, icon, lasting, logo, onSignedOut, plural, toast } from './ui.js';

const REFRESH_MS = 5000;
// How long the five-second redraw waits for a press to end. A press that never ends for this page (the button was
// let go outside the window) must not stop it from keeping up.
const PRESS_WAIT_MS = 1200;
// Work that is over within this is not said at the top: a page that has its answer at once would only flash there.
const WORK_AFTER_MS = 160;

const today = () => new Date().toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
const PAGES = [
  { group: 'Replica', id: 'today', label: 'Today', mark: 'sun', draw: drawToday, about: today, rail: true },
  { group: 'Replica', id: 'needs', label: 'Needs you', mark: 'inbox', draw: drawNeeds, about: () => 'Nothing here happens until you say so', count: () => waiting() },
  { group: 'Replica', id: 'memory', label: 'Memory', mark: 'waypoints', draw: drawMemory, about: () => 'What it knows, where from, and who may hear it' },
  { group: 'Replica', id: 'public', label: 'Public page', short: 'Public', mark: 'globe', draw: drawPublic, about: () => 'Where other people talk to your replica' },
  { group: 'Replica', id: 'replicas', label: 'Other replicas', short: 'Others', mark: 'users', draw: drawReplicas, about: () => 'Each one runs on its own computer and answers by its owner\'s rules' },
  { group: 'Its computer', id: 'machine', label: 'Machine', mark: 'server', draw: drawMachine, about: () => 'A Fly.io Sprite that is yours alone' },
  { group: 'Its computer', id: 'saves', label: 'Save points', short: 'Saves', mark: 'history', draw: drawSaves, about: () => 'The whole computer, saved. Go back to any of them' },
  { group: 'You', id: 'rules', label: 'Rules', mark: 'shield-check', draw: drawRules, about: () => 'Checked in plain code, outside the model' },
  { group: 'You', id: 'apps', label: 'Connections', short: 'Apps', mark: 'plug', draw: drawApps, about: () => 'Where it works and where it asks you' },
  { group: 'You', id: 'receipts', label: 'Receipts', mark: 'receipt-text', draw: drawReceipts, about: () => 'Everything it did or refused' },
];
let current = PAGES.find(({ id }) => id === location.hash.slice(1)) ?? PAGES[0];

/* ---------- moving about ---------- */

store.go = (id) => {
  $('app').classList.remove('rail-open');
  current = PAGES.find((p) => p.id === id);
  history.replaceState(null, '', `#${id}`);
  draw();
  $('page').scrollTop = 0;
  $('page').focus();
};

// Where there is no room for the cards beside the page, they come over it.
store.panel = () => {
  $('app').classList.toggle('rail-open');
  drawRail();
};

// Redrawn without moving what is being read.
function drawPage() {
  const tops = [...$('page').querySelectorAll('[data-keep]')].map((el) => [el.dataset.keep, el.scrollTop]);
  const { scrollTop } = $('page');
  $('page').className = `page page-${current.id}`;
  $('page').replaceChildren(...[current.draw()].flat().filter(Boolean));
  $('page').scrollTop = scrollTop;
  tops.forEach(([name, top]) => { const el = $('page').querySelector(`[data-keep="${name}"]`); if (el) el.scrollTop = top; });
}

function draw() {
  $('app').classList.toggle('no-rail', !current.rail);
  // Each page has its own colour; the page, its header and its place in the list take it from here.
  $('app').dataset.page = current.id;
  drawNav();
  drawTop();
  drawRail();
  drawPage();
}

store.changed = ({ rail = false } = {}) => {
  if ($('app').hidden) return;
  if (!rail) return draw();
  drawNav();
  drawRail();
};

async function enter() {
  await load();
  // "Tomorrow" is counted in the owner's zone, which only their browser knows.
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (zone && zone !== store.state.settings.timeZone) call('/owner/settings', { timeZone: zone }).catch((error) => console.warn(error.message));
  $('gate').hidden = true;
  $('app').hidden = false;
  draw();
}
onEnter(enter);
onSignedOut(() => { showGate().catch((error) => toast(error.message, true)); });

// A press that begins on a button and ends on the copy drawn in its place is no click at all: the browser sends
// none. So the redraw that comes by itself waits while a mouse button or a finger is down.
let isPressing = false;
addEventListener('pointerdown', () => { isPressing = true; }, true);
// A finger that turns its press into a scroll sends `pointercancel` and never `pointerup`.
for (const kind of ['pointerup', 'pointercancel']) addEventListener(kind, () => { isPressing = false; }, true);

function pressOver() {
  if (!isPressing) return Promise.resolve();
  return new Promise((done) => {
    const end = () => {
      clearTimeout(tooLong);
      removeEventListener('pointerup', end, true);
      removeEventListener('pointercancel', end, true);
      // The click comes after the pointer lifts, and a timer's turn comes after the click.
      setTimeout(done, 0);
    };
    const tooLong = setTimeout(end, PRESS_WAIT_MS);
    addEventListener('pointerup', end, true);
    addEventListener('pointercancel', end, true);
  });
}

async function refresh() {
  if ($('app').hidden || document.hidden) return;
  const isNew = await load();
  await pressOver();
  drawTop();
  drawRail();
  if (!isNew) return;
  drawNav();
  // Redrawing under someone's hands would take their cursor away.
  const isBusy = $('page').contains(document.activeElement) && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
  if (!isBusy && !(current.id === 'today' && isTalking())) drawPage();
}

/* ---------- around the page ---------- */

function drawNav() {
  const groups = [...new Set(PAGES.map((p) => p.group))];
  $('nav').replaceChildren(...groups.flatMap((group) => [
    h('p', { class: 'nav-group' }, group),
    ...PAGES.filter((p) => p.group === group).map((p) => {
      const count = p.count?.() ?? 0;
      return h('button', { type: 'button', class: 'nav-item', 'data-page': p.id, 'aria-current': p === current ? 'page' : false, onclick: () => store.go(p.id) }, h('span', { class: 'nav-mark' }, icon(p.mark, 15)), h('span', { class: 'nav-label' }, p.label), h('span', { class: 'nav-short' }, p.short ?? p.label), count ? h('b', { class: 'count' }, String(count)) : null);
    }),
  ]));
  const { name } = store.state.owner;
  const { awake } = store.state;
  $('who').replaceChildren(
    h('img', { class: 'face face-img', src: '/replica/app/face.svg', width: 38, height: 38, alt: '' }),
    h('span', { class: 'who' }, h('b', {}, name), h('small', { class: `who-state ${awake.held ? '' : 'who-rest'}` }, awake.held ? 'Awake' : 'Naps when idle')),
    h('button', { class: 'bare', type: 'button', title: 'Sign out', 'aria-label': 'Sign out', onclick: doing(async () => { await call('/owner/sign-out', {}); await showGate(); }) }, icon('log-out', 16)),
  );
}

// What the pages show as under way right now, in their own words: an answer awaited, a page asking its machine, a
// button whose work runs. Each of those carries the dot grid, which is how it is found. Null when nothing is.
function workNow() {
  const mark = $('page').querySelector('.grid') ?? $('rail').querySelector('.grid');
  if (!mark) return null;
  const words = mark.closest('.dots')?.getAttribute('aria-label') ?? mark.closest('.blank-wait')?.querySelector('b')?.textContent ?? mark.parentElement.textContent;
  return words?.trim() || 'Working';
}

// The words the pill at the top shows for work under way, or null while it shows how the machine is kept.
let shownWork = null;
let workTimer = 0;

function pulse() {
  const { awake } = store.state;
  const rest = awake.held ? 'Awake day and night' : 'Sleeps when idle';
  // data-rest: the tour names this button by its words at rest, also while it says what is under way.
  return h('button', { type: 'button', class: ['pulse', awake.held ? 'pulse-on' : '', shownWork ? 'pulse-work' : ''].filter(Boolean).join(' '), title: `No restart for ${lasting(Math.floor(awake.up / 60))}`, 'data-rest': rest, 'aria-label': shownWork ? `${rest}. Now: ${shownWork}` : false, onclick: store.panel },
    shownWork ? grid() : h('i', {}), h('span', {}, shownWork ?? rest));
}

function drawPulse() {
  const old = $('top').querySelector('.pulse');
  if (!old) return;
  const hadFocus = old === document.activeElement;
  const now = pulse();
  old.replaceWith(now);
  if (hadFocus) now.focus();
}

function showWork(words) {
  if (words === shownWork) return;
  shownWork = words;
  drawPulse();
}

// Called on every change to the pages. Work that has ended leaves the pill at once; work that begins has to last a
// moment before it is said there.
function watchWork() {
  const now = workNow();
  if (now === null || shownWork !== null) {
    clearTimeout(workTimer);
    workTimer = 0;
    return showWork(now);
  }
  workTimer ||= setTimeout(() => {
    workTimer = 0;
    showWork(workNow());
  }, WORK_AFTER_MS);
  return null;
}

function drawTop() {
  $('top').replaceChildren(
    h('span', { class: 'top-mark' }, icon(current.mark, 20)),
    h('div', { class: 'top-words' }, h('h1', {}, current.label), h('p', {}, current.about())),
    pulse(),
    h('button', { class: 'square', type: 'button', title: 'Light or dark', 'aria-label': 'Light or dark', onclick: turnTheme }, icon(document.documentElement.dataset.theme === 'dark' ? 'sun' : 'moon', 16)),
  );
}

function turnTheme() {
  const isDark = document.documentElement.dataset.theme !== 'dark';
  document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
  localStorage.setItem('theme', isDark ? 'dark' : 'light');
  drawTop();
}

const railHead = (label, id, more) => h('header', { class: 'rail-head' }, h('h2', {}, label), id ? h('button', { type: 'button', class: 'linky', onclick: () => store.go(id) }, more) : null);

function drawRail() {
  if (!current.rail && !$('app').classList.contains('rail-open')) return $('rail').replaceChildren();
  // A key half typed must not vanish under the owner.
  if ($('rail').contains(document.activeElement) && /^(INPUT|SELECT)$/.test(document.activeElement.tagName)) return null;
  const { held, receipts } = store.state;
  return $('rail').replaceChildren(
    h('section', {}, railHead('Needs you', held.length ? 'needs' : null, 'All'),
      held.length ? h('ul', { class: 'rail-list' }, ...held.slice(0, 3).map((r) => h('li', {}, h('button', { type: 'button', class: 'rail-ask', onclick: () => store.go('needs') }, h('b', {}, r.what.charAt(0).toUpperCase() + r.what.slice(1)), h('small', {}, by(r.actor))))))
        : h('p', { class: 'good' }, icon('check', 16), 'Nothing needs you.')),
    h('section', {}, railHead('In reach', 'apps', 'Manage'),
      h('ul', { class: 'tiles' }, ...apps().map((app) => h('li', { class: `tile ${app.on ? '' : 'tile-off'}`, title: app.on ? app.name : `${app.name}, not connected` }, logo(app.id, 22))))),
    memoryCard(),
    awakeCard(),
    h('section', {}, railHead('Latest receipts', 'receipts', 'All'),
      h('ul', { class: 'rail-list' }, ...receipts.last.slice(0, 3).map((r) => {
        const { text, chip, tone } = receiptWords(r);
        return h('li', { class: 'rail-receipt' }, h('div', {}, h('b', {}, text), h('small', {}, at(r.at))), tone ? h('span', { class: `chip chip-${tone}` }, chip) : null);
      }))),
  );
}

function memoryCard() {
  const { memory } = store.state;
  if (!memory.unlocked) {
    return h('section', { class: 'note-card note-grey' }, h('b', {}, icon('lock', 16), 'Memory locked'), h('p', {}, 'It still answers with open facts, takes notes and holds drafts. It learns nothing until you open it.'),
      unlockForm((key, hours) => act('/owner/unlock', { key, hours }, 'Memory open')));
  }
  const left = Math.max(0, Math.round((new Date(memory.until) - Date.now()) / 60000));
  return h('section', { class: 'note-card note-green' }, h('b', {}, icon('lock-open', 16), 'Memory open'), h('p', {}, `${plural(memory.facts.length, 'fact')} only you can hear. Locks by itself in ${lasting(left)}.`),
    button('Lock now', { mark: 'lock', onclick: doing(() => act('/owner/lock', {}, 'Locked')) }));
}

function awakeCard() {
  const { awake, settings } = store.state;
  const head = awake.held ? 'Awake day and night' : settings.awake ? 'Not held awake' : 'Sleeps when idle';
  // Once GitHub may wake it, resting loses nothing. The demo's made-up owner may have no hook at all.
  const isWoken = Boolean(store.state.hook?.on);
  const text = awake.problem ? `The machine refused: ${awake.problem}`
    : awake.held ? `Its machine stays on for you. ${isWoken ? 'Let it rest: asleep it spends no credit, and GitHub still wakes it.' : 'Let it rest to save credit, and set GitHub to wake it on the Machine page.'}`
      : isWoken ? 'It wakes for a message, and when GitHub calls about a new issue or comment.' : 'It wakes for a message, and watches nothing while it sleeps.';
  return h('section', { class: `note-card ${awake.held ? 'note-blue' : 'note-amber'}` }, h('b', {}, icon(awake.held ? 'activity' : 'moon', 16), head), h('p', {}, text),
    button(settings.awake ? 'Let it rest' : 'Keep it awake', { look: settings.awake ? 'quiet' : 'main', mark: settings.awake ? 'moon' : 'zap', onclick: doing(() => set({ awake: !settings.awake }, settings.awake ? 'It may sleep now' : 'Awake from now on')) }));
}

$('brand').append(...brand(26));
// aria-label: the words of an awaited answer are kept there, and a page may change them while it waits.
const work = new MutationObserver(watchWork);
[$('page'), $('rail')].forEach((part) => work.observe(part, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['aria-label'] }));
setInterval(() => refresh().catch((error) => (error instanceof SignedOut ? showGate() : console.warn(error.message))), REFRESH_MS);

enter().catch((error) => (error instanceof SignedOut ? showGate() : toast(error.message, true)));
