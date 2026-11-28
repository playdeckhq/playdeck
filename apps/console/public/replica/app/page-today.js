import { heldCard } from './page-needs.js';
import { drawGraph } from './graph.js';
import { apps, choiceOf, hasApp, load, receiptWords, sentence, set, store } from './store.js';
import { SignedOut, button, call, doing, h, icon, lasting, logo, plural, tally, thinking as waitingFor } from './ui.js';

const DAY_MS = 86_400_000;
const chat = [];
let working = false;
let typed = '';

export const isTalking = () => working;

function hello(hour) {
  if (hour < 12) return 'Good morning';
  return hour < 18 ? 'Good afternoon' : 'Good evening';
}

// Said from the receipts and the memory, never from the model: the first thing the owner reads must be true.
function summary() {
  const { receipts, held, memory, settings, awake, hook } = store.state;
  const recent = receipts.last.filter((r) => Date.now() - new Date(r.at) < DAY_MS).map(receiptWords);
  const alone = recent.filter((r) => r.chip === 'By your rule').length;
  const refused = recent.filter((r) => r.group === 'away').length;
  const sources = memory.unlocked ? [...new Set(memory.facts.map((f) => f.from?.split('/')[0]).filter(Boolean))] : [];
  return [
    alone ? `Since yesterday I did ${plural(alone, 'thing')} alone under your rules.` : null,
    refused ? `I turned ${plural(refused, 'request')} away.` : null,
    held.length ? `${plural(held.length, 'draft')} ${held.length === 1 ? 'waits' : 'wait'} for your yes.` : 'Nothing waits for your yes.',
    memory.unlocked ? `I know ${plural(memory.facts.length, 'thing')} about you${sources.length ? `, from ${sources.slice(0, 3).join(', ').replace(/, ([^,]+)$/, ' and $1')}` : ''}.` : 'My memory is locked, so I hold drafts and learn nothing until you open it.',
    settings.watching && settings.repos.length ? `I am watching ${plural(settings.repos.length, 'repository', 'repositories')}${awake.held ? ' day and night' : hook?.on ? ', and GitHub wakes me when someone writes there' : ' while I am awake'}.` : null,
  ].filter(Boolean).join(' ');
}

const stat = (tone, mark, label, value, go) => h('button', { type: 'button', class: `stat-card stat-${tone}`, onclick: go },
  h('span', { class: 'stat-mark' }, icon(mark, 18)), h('small', {}, label), h('b', {}, String(value)));

// Counted by the server from the receipts and the heartbeat, like the summary: numbers the owner can check.
function stats() {
  const { held, memory, open, week, sleep } = store.state;
  const since = sleep?.awakeSince ? Math.floor((Date.now() - new Date(sleep.awakeSince)) / 60000) : null;
  return h('div', { class: 'stats' },
    stat('blue', 'message-circle', 'Answered this week', week?.answered ?? 0, () => store.go('receipts')),
    stat('amber', 'zap', 'Waiting for your yes', held.length, () => store.go('needs')),
    memory.unlocked ? stat('violet', 'layers', 'Facts it knows', memory.facts.length + open.length, () => store.go('memory')) : stat('violet', 'globe', 'Facts anyone may hear', open.length, () => store.go('memory')),
    stat('green', 'activity', 'Awake for', since === null ? 'Not yet known' : lasting(since), () => store.go('machine')));
}

function cards(send, start) {
  const { settings } = store.state;
  const watched = settings.watching && settings.repos.length;
  return [
    watched
      ? ['amber', 'message-square-reply', 'Reply to an issue', 'Name it, I draft, you approve', () => start(`Reply on ${settings.repos[0]} issue `)]
      : ['amber', 'git-branch', 'Watch a repository', 'New issues get a draft in your words', () => store.go('apps')],
    ['blue', 'brain', 'What do you know about me?', 'Answered from what you kept', () => send('What do you know about me?')],
    settings.door
      ? ['green', 'globe', 'Share your public page', 'People ask, I answer what you opened', () => store.go('public')]
      : ['green', 'globe', 'Let others ask me', 'Open your public page', () => store.go('public')],
    ['pink', 'lightbulb', 'Tell me something to remember', 'A person, a project, a preference', () => start('Remember that ')],
  ].map(([tone, mark, head, hint, pick]) => h('button', { type: 'button', class: `try try-${tone}`, onclick: pick }, h('span', { class: 'try-mark' }, icon(mark, 17)), h('b', {}, head), h('small', {}, hint)));
}

// What is still open between now and a replica that works alone. Gone once all of it is done.
function steps() {
  const { settings, memory, awake } = store.state;
  const list = [
    [true, 'Passkey made', 'Only you can sign in', null],
    [memory.unlocked ? memory.facts.length > 0 : true, 'Give it a head start', 'Read a profile of yours, keep what is right', () => store.go('memory'), 'Read one'],
    [awake.held, 'Keep it awake', 'So it works while you sleep', doing(() => set({ awake: true }, 'Awake from now on')), 'Keep it awake'],
    [settings.watching && settings.repos.length > 0, 'Give it a repository', hasApp('github') ? 'GitHub is connected' : 'Connect GitHub first', () => store.go('apps'), 'Choose'],
    [settings.askOn !== 'web', 'Choose where it asks you', 'Telegram or Slack, or stay with this page', () => store.go('apps'), 'Choose'],
    [settings.door, 'Open your public page', 'It answers with facts you opened, nothing else', () => store.go('public'), 'Open'],
  ];
  const done = list.filter(([isDone]) => isDone).length;
  if (done === list.length) return null;
  return h('section', { class: 'card steps' }, h('header', {}, h('b', {}, 'From here to working while you sleep'), h('small', {}, `${done} of ${list.length}`)), tally(done, list.length, 'Steps done'),
    h('ul', {}, ...list.map(([isDone, label, note, go, verb]) => h('li', { class: isDone ? 'step-done' : '' }, h('span', { class: 'step-mark' }, isDone ? icon('check', 13) : null), h('div', {}, h('b', {}, label), h('small', {}, note)), !isDone && go ? button(verb, { onclick: go }) : null))));
}

function known() {
  const { memory, open } = store.state;
  if (!memory.unlocked) return null;
  const facts = [...memory.facts, ...open].filter((f) => !choiceOf(f.relation));
  if (!facts.length) return null;
  return h('section', { class: 'card known' }, h('header', {}, h('b', {}, 'What I know about you'), h('button', { type: 'button', class: 'linky', onclick: () => store.go('memory') }, `All ${facts.length}`)),
    h('div', { class: 'map-box' }, drawGraph(facts, { perBranch: 3, most: 8, isSmall: true, onPick: () => store.go('memory') })));
}

const turn = (...inside) => h('div', { class: 'turn' }, h('img', { class: 'turn-face', src: '/replica/app/mark.svg', width: 32, height: 32, alt: '' }), h('div', { class: 'turn-body' }, h('p', { class: 'turn-who' }, 'Your replica'), ...inside));

function drawTurn({ mine, text, did = [], learned = [], thinking, isBad }) {
  if (mine) return h('p', { class: 'bubble' }, text);
  if (thinking) return turn(waitingFor('Thinking'));
  const held = did.filter((d) => d.state === 'held').map(({ id }) => store.state.held.find((r) => r.id === id)).filter(Boolean);
  return turn(
    h('p', { class: `said ${isBad ? 'bad' : ''}` }, text),
    ...did.filter((d) => d.state !== 'held').map((d) => h('p', { class: `chip chip-line ${d.state === 'done' ? 'chip-green' : 'chip-red'}` }, icon(d.state === 'done' ? 'check' : 'x', 13), d.state === 'done' ? `Done: ${d.what}` : `Not done: ${d.what ?? 'that'}. ${d.why}`)),
    ...held.map((r) => heldCard(r)),
    learned.length ? h('p', { class: 'chip chip-line chip-green' }, icon('brain', 13), h('span', {}, 'Learned: ', ...learned.flatMap((f, i) => [i ? '; ' : '', ...sentence(f)]))) : null,
  );
}

export function drawToday() {
  const { owner } = store.state;
  const box = h('textarea', { rows: 1, maxlength: 2000, placeholder: 'Ask your replica anything', 'aria-label': 'Message to your replica' });
  box.value = typed;
  const list = h('div', { class: 'talk', 'data-keep': 'talk', 'aria-live': 'polite' });
  const toEnd = () => requestAnimationFrame(() => { list.scrollTop = list.scrollHeight; });
  const redraw = () => list.replaceChildren(h('div', { class: 'talk-in' }, chat.length ? null : stats(), opening(), ...chat.map(drawTurn)));

  async function send(text) {
    if (working) return;
    working = true;
    typed = '';
    box.value = '';
    chat.push({ mine: true, text }, { thinking: true });
    redraw();
    toEnd();
    let answer;
    try {
      const { reply, did, learned } = await call('/owner/chat', { text });
      answer = { text: reply, did, learned };
      await load();
    } catch (error) {
      if (error instanceof SignedOut) throw error;
      answer = { text: `That did not work: ${error.message}`, isBad: true };
    } finally {
      working = false;
      chat.pop();
    }
    chat.push(answer);
    store.changed();
    const now = document.querySelector('.talk');
    if (now) now.scrollTop = now.scrollHeight;
    document.querySelector('.composer textarea')?.focus();
  }

  const start = (words) => {
    box.value = words;
    typed = words;
    box.focus();
  };

  function opening() {
    return turn(
      h('p', { class: 'said' }, `${hello(new Date().getHours())}, ${owner.name}. ${summary()}`),
      h('p', { class: 'said' }, 'What should I take off your plate? Nothing leaves without your yes, until you make a rule that says otherwise.'),
      store.state.memory.unlocked ? null : button('Open my memory', { look: 'main only-small', mark: 'lock-open', onclick: store.panel }),
      h('div', { class: 'tries' }, ...cards((text) => doing(() => send(text))(), start)),
      chat.length ? null : steps(),
      chat.length ? null : known(),
    );
  }

  const form = h('form', { class: 'composer', onsubmit: doing(() => (box.value.trim() ? send(box.value.trim()) : null)) },
    box,
    h('div', { class: 'composer-foot' },
      h('button', { class: 'reach', type: 'button', onclick: () => store.go('apps') }, ...apps().filter((a) => a.on).map((a) => logo(a.id, 15)), `${plural(apps().filter((a) => a.on).length, 'app')} in reach`),
      h('span', { class: 'soft composer-note' }, 'This talk is not written down'),
      h('button', { class: 'send', type: 'submit', 'aria-label': 'Send' }, icon('arrow-up', 17))));
  box.addEventListener('input', () => {
    typed = box.value;
    box.style.height = 'auto';
    box.style.height = `${Math.min(box.scrollHeight, 160)}px`;
  });
  box.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  redraw();
  return [list, h('div', { class: 'composer-box' }, form)];
}
