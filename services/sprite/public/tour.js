// A guided try-out of the demo: twelve small things to do, on the real pages, and the tour goes on once each is done.
// It lights the one control to use and blocks the rest, so the visitor does the work and sees what comes of it.
// Only for the made-up person at /demo, never for an owner.
import { store } from './store.js';
import { $, h, icon, plural } from './ui.js';

const SEEN = 'demo-tour-seen';
// Long enough for the first page to be seen before the tour dims it.
const FIRST_WAIT_MS = 600;
// One letter of a suggested question, written for the visitor: quick, but slow enough to see where the words go.
const KEY_MS = 22;
const PAD = 6;
const GAP = 14;
const EDGE = 12;
const DOCKED = matchMedia('(max-width: 640px)');
const CALM = matchMedia('(prefers-reduced-motion: reduce)');
// /demo, with or without a closing slash.
const IS_DEMO = /^\/demo\/?$/.test(location.pathname);

const one = (selector) => document.querySelector(selector);
const all = (selector) => [...document.querySelectorAll(selector)];
const isShown = (el) => Boolean(el?.isConnected && el.getClientRects().length);
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/* ---------- what the pages show, as the steps ask about it ---------- */

const bubbles = () => all('.talk .bubble').length;
const lastTurn = () => one('.talk-in > .turn:last-child');
// An answer is there once the dots that stood for it are gone and it is not the page's "that did not work".
const isAnswered = ({ base, sawBusy }) => sawBusy && !one('.talk .dots') && bubbles() > base.bubbles && !lastTurn()?.querySelector('.said.bad');
const visitSaid = () => all('.demo-visit-thread > *').length;
const visitReplies = () => all('.demo-visit-thread > .demo-visit-reply').length;
const isPanelOpen = () => $('app').classList.contains('rail-open');
// The card that says whether its computer is kept awake: blue while it is, amber while it may nap.
const restCard = () => one('.rail .note-blue, .rail .note-amber');
const decided = () => one('.needs-more > section:last-child') ?? one('.page-needs .column > section:last-child');
const rulesNow = () => JSON.stringify(store.state.rules);

// Each step: the page it is on, what to do there (`text`), what is lit (`at`), and how the tour knows it was done.
// `note` is taken once what is lit has been drawn; `done` is asked after every change of the page. `tries` are words
// the tour can write into `box` for the visitor, and `act` is the press it can make for them.
const STEPS = [
  {
    page: 'today', title: 'Ask it something',
    text: 'This is the replica of Alex, a made-up person. Type a question in the box and press Enter, or pick one of these.',
    tries: ['What do you know about me?', 'Who is Emma?'],
    box: () => one('.composer textarea'),
    // Once it has answered, the question and the answer are lit with the box, so the card does not sit over them.
    at: ({ isDone }) => [one('.composer'), ...(isDone ? [all('.talk .bubble').at(-1), lastTurn()] : [])],
    note: () => ({ bubbles: bubbles() }),
    busy: () => Boolean(one('.talk .dots')),
    done: isAnswered,
    after: 'It answered from the facts Alex let it keep, and from nothing else.',
  },
  {
    page: 'today', title: 'Give it a job',
    text: 'Asking is safe. Now ask for something that would leave its computer: a reply on GitHub.',
    tries: ['Reply on acme/site issue 44'],
    box: () => one('.composer textarea'),
    at: ({ isDone }) => [one('.composer'), ...(isDone ? [all('.talk .bubble').at(-1), lastTurn()] : [])],
    note: () => ({ bubbles: bubbles(), held: store.state.held.length }),
    busy: () => Boolean(one('.talk .dots')),
    done: isAnswered,
    after: ({ base }) => (store.state.held.length > base.held
      ? 'It wrote the reply and stopped. No rule lets it post alone, so the draft waits for your yes.'
      : `It answered without a draft this time. ${plural(store.state.held.length, 'draft')} already wait in Needs you.`),
  },
  {
    page: 'needs', title: 'Approve a draft',
    text: 'This draft is waiting for you. Change the words if you like, then press Approve or Decline.',
    act: () => one('.split-main .held .main')?.click(),
    at: ({ isDone }) => (isDone ? decided() : one('.split-main .held')) ?? one('.page-needs .how'),
    note: () => ({ held: store.state.held.length }),
    done: ({ base }) => store.state.held.length < base.held || !store.state.held.length,
    after: ({ base }) => {
      if (!base.held) return 'Nothing waits for you now. A draft lands here whenever no rule covers what it wants to do.';
      return store.state.receipts.last[0]?.kind === 'declined'
        ? 'Declined. Nothing was sent, and a receipt says so.'
        : 'Approved. A real replica posts it now. Its whole computer was saved first, and a receipt says what left.';
    },
  },
  {
    page: 'memory', title: 'Choose who may hear a fact',
    text: 'Everything it knows is listed with where it came from. Press the pill on a fact: “Anyone” lets strangers hear it, “Only you” keeps it yours.',
    act: () => (one('.page-memory .facts .pill:not(.pill-open)') ?? one('.page-memory .facts .pill'))?.click(),
    at: () => all('.page-memory .facts .list > li').slice(0, 5),
    note: () => ({ open: store.state.open.length }),
    done: ({ base }) => store.state.open.length !== base.open,
    after: ({ base }) => (store.state.open.length > base.open
      ? 'Anyone who asks may hear that fact now. The rest stay sealed on its disk, under your key.'
      : 'Strangers no longer hear that one. It is yours alone again.'),
  },
  {
    page: 'public', title: 'Ask as a stranger',
    text: 'This is what a visitor to Alex’s page sees. Ask something the way a stranger would.',
    tries: ['What does Alex work on?', 'Does Tide ship to Norway?'],
    box: () => one('.demo-visit-ask input'),
    at: () => one('.page-public .pre'),
    note: () => ({ said: visitSaid(), replies: visitReplies() }),
    busy: () => Boolean(one('.demo-visit-thread .dots')),
    done: ({ base, sawBusy }) => sawBusy && !one('.demo-visit-thread .dots') && visitSaid() > base.said,
    after: ({ base }) => (visitReplies() > base.replies
      ? 'It answered from the open facts and nothing else. Where it does not know, it says so and takes a note for you.'
      : 'Your rules kept that answer back, so the stranger heard nothing.'),
  },
  {
    page: 'replicas', title: 'Ask someone else’s replica',
    text: 'These people are examples, each with a replica on a computer of its own. Pick one and ask.',
    tries: ['How would you build the first version?', 'What do you work on?'],
    box: () => one('.ask-box input[type="text"]'),
    at: () => one('.ask-box'),
    busy: () => Boolean(one('.heard .dots')),
    done: ({ sawBusy }) => sawBusy && !one('.heard .dots') && isShown(one('.heard')),
    after: 'That came from another replica, from what its owner made public. Yours may ask them for you too, under your rules.',
  },
  {
    page: 'machine', title: 'Decide when it sleeps',
    // Two presses: the pill at the top opens its cards, and the card there lets it rest or keeps it awake.
    phase: () => (isPanelOpen() ? 'cards' : 'top'),
    text: () => (isPanelOpen()
      ? `Now press “${restCard()?.querySelector('button')?.textContent ?? 'Let it rest'}”.`
      : `Its computer is a Fly.io Sprite of its own. Press “${one('.top .pulse')?.dataset.rest ?? 'Awake day and night'}” at the top.`),
    act: () => (isPanelOpen() ? restCard()?.querySelector('button') : one('.top .pulse'))?.click(),
    at: ({ isDone }) => {
      if (isDone) return one('.machine-hero');
      return isPanelOpen() ? restCard() : one('.top .pulse');
    },
    note: () => ({ awake: store.state.settings.awake }),
    done: ({ base }) => store.state.settings.awake !== base.awake,
    // The cards lie over the page, and what changed is on the page.
    settle: () => { if (isPanelOpen()) store.panel(); },
    after: () => (store.state.settings.awake
      ? 'Its computer stays on day and night now, so it watches while you sleep.'
      : 'It naps when nobody writes. Asleep it spends nothing and its disk stays, and a message or a call from GitHub wakes it.'),
  },
  {
    page: 'saves', title: 'Save its whole computer',
    text: 'A save point keeps the whole disk, memory and all. Press “Save now”.',
    act: () => one('.saves > header button')?.click(),
    at: () => [one('.saves > header'), one('.saves .save')],
    note: () => ({ points: all('.saves .save').length }),
    done: ({ base }) => all('.saves .save').length > base.points,
    after: 'Saved. One is also made before each thing it does for you, so any act can be undone.',
  },
  {
    page: 'saves', title: 'Ask its past selves',
    text: 'Every save point still knows what it knew that day. Ask one question and its past selves answer.',
    tries: ['What do you work on?', 'What are you building next?'],
    box: () => one('.dinner input'),
    at: () => one('.dinner'),
    busy: () => Boolean(one('.dinner .dots')),
    done: ({ sawBusy }) => sawBusy && !one('.dinner .dots') && Boolean(one('.dinner .seats')),
    after: 'One question, different days, different answers. Going back to one of them for real takes your passkey.',
  },
  {
    page: 'rules', title: 'Change a rule',
    text: 'Every act is checked against these rules before it happens. Set any of them to “Do it”, “Ask me” or “Never”.',
    act: () => one('.page-rules .rules .seg-effects [aria-pressed="false"]')?.click(),
    at: () => one('.page-rules .rules'),
    note: () => ({ rules: rulesNow() }),
    done: ({ base }) => rulesNow() !== base.rules,
    after: 'Saved, with a receipt. The check is plain code outside the model, so no clever message can talk it round.',
  },
  {
    page: 'apps', title: 'Connect a coding agent',
    text: 'Cursor, Codex or any MCP client can ask your replica about you before it guesses. Type a name and press “Connect an agent”.',
    tries: ['Codex'],
    box: () => one('.agents-card form input'),
    at: () => one('.agents-card'),
    note: () => ({ helpers: store.state.helpers.length }),
    done: ({ base }) => store.state.helpers.length > base.helpers,
    after: 'That key is shown once. With it the agent hears only what you share, and what it learns about you waits for your yes.',
  },
  {
    page: 'receipts', title: 'Check a receipt',
    text: 'Everything you did in this tour is written here. Press any line to open it.',
    // A press on the line that is open already changes nothing on the page, so the press itself is what counts.
    tap: '.receipts .line',
    act: () => all('.receipts .line')[1]?.click(),
    at: ({ isDone }) => (isDone ? [one('.receipt-side'), one('.receipts')].find(isShown) : one('.receipts')),
    done: ({ tapped }) => tapped,
    after: 'Each receipt holds the fingerprint of the one before it, so nobody can quietly change the past. That is the whole replica.',
  },
];

let tour = null;

const say = (words) => (typeof words === 'function' ? words(tour) : words);

/* ---------- where things are ---------- */

// What of an element is really on screen: every box it scrolls or hides inside cuts it.
function visibleRect(el) {
  let { left, top, right, bottom } = el.getBoundingClientRect();
  for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(up);
    if (overflowX === 'visible' && overflowY === 'visible') continue;
    const box = up.getBoundingClientRect();
    [left, top, right, bottom] = [Math.max(left, box.left), Math.max(top, box.top), Math.min(right, box.right), Math.min(bottom, box.bottom)];
  }
  [left, top, right, bottom] = [Math.max(left, 0), Math.max(top, 0), Math.min(right, innerWidth), Math.min(bottom, innerHeight)];
  return right > left && bottom > top ? { left, top, right, bottom } : null;
}

const targetsOf = (step) => [step.at(tour)].flat().filter(isShown);

function areaOf(targets) {
  const rects = targets.map(visibleRect).filter(Boolean);
  if (!rects.length) return null;
  const pick = (side, most) => most(...rects.map((r) => r[side]));
  return { left: pick('left', Math.min) - PAD, top: pick('top', Math.min) - PAD, right: pick('right', Math.max) + PAD, bottom: pick('bottom', Math.max) + PAD };
}

function scrollerOf(el) {
  for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(up).overflowY) && up.scrollHeight > up.clientHeight + 1) return up;
  }
  return null;
}

// Brings what is lit into view, all of it where it fits. On a phone the card covers the bottom, so it goes above the
// card; what cannot move, like the box you type in, keeps its place and the card goes to the top instead.
// True when the card has to go to the top.
function reveal(targets) {
  const rects = targets.map((el) => el.getBoundingClientRect());
  const [top, bottom] = [Math.min(...rects.map((r) => r.top)), Math.max(...rects.map((r) => r.bottom))];
  const box = scrollerOf(targets[0]);
  if (!box) return DOCKED.matches && bottom > innerHeight - tour.card.offsetHeight - EDGE * 2;
  const edge = box.getBoundingClientRect();
  const room = { top: edge.top + EDGE, bottom: Math.min(edge.bottom, DOCKED.matches ? innerHeight - tour.card.offsetHeight - EDGE * 2 : innerHeight) - EDGE };
  let by = bottom > room.bottom ? bottom - room.bottom : 0;
  // Taller than the room: its top shows.
  if (top - by < room.top) by = top - room.top;
  const left = box.scrollHeight - box.clientHeight - box.scrollTop;
  if (Math.abs(by) > 1) box.scrollBy({ top: by, behavior: CALM.matches ? 'auto' : 'smooth' });
  // At the end of its page it cannot rise above the card, so there too the card goes to the top.
  return DOCKED.matches && by > left + 1;
}

/* ---------- drawing ---------- */

const holePath = ({ left: x, top: y, right, bottom }, r) => {
  const [w, hgt] = [right - x, bottom - y];
  const round = Math.min(r, w / 2, hgt / 2);
  return `M${x + round} ${y}h${w - 2 * round}a${round} ${round} 0 0 1 ${round} ${round}v${hgt - 2 * round}a${round} ${round} 0 0 1 ${-round} ${round}h${2 * round - w}a${round} ${round} 0 0 1 ${-round} ${-round}v${2 * round - hgt}a${round} ${round} 0 0 1 ${round} ${-round}z`;
};

// The dim is a shadow round the hole, which can glide from step to step; clicks are stopped by a path with the same
// hole, so inside it the page works as usual and outside it nothing does.
function drawHole(area) {
  const { hole, block } = tour;
  const whole = `M0 0H${innerWidth}V${innerHeight}H0Z`;
  block.firstChild.setAttribute('d', area ? `${whole}${holePath(area, 14)}` : whole);
  hole.classList.toggle('tour-hole-none', !area);
  const shown = area ?? { left: innerWidth / 2, top: innerHeight / 2, right: innerWidth / 2, bottom: innerHeight / 2 };
  hole.style.transform = `translate(${shown.left}px, ${shown.top}px)`;
  hole.style.width = `${shown.right - shown.left}px`;
  hole.style.height = `${shown.bottom - shown.top}px`;
}

// Beside what is lit: below, above, right, left, each kept inside the window. The first that hides none of it wins;
// where every side hides some, the one that hides least.
function drawCard(area) {
  const { card } = tour;
  card.classList.toggle('tour-card-high', DOCKED.matches && tour.isHigh);
  if (DOCKED.matches) {
    card.style.transform = '';
    return;
  }
  const [w, hgt] = [card.offsetWidth, card.offsetHeight];
  const inside = ([left, top]) => [Math.min(Math.max(left, EDGE), innerWidth - w - EDGE), Math.min(Math.max(top, EDGE), innerHeight - hgt - EDGE)];
  const spots = area
    ? [[area.left, area.bottom + GAP], [area.left, area.top - GAP - hgt], [area.right + GAP, area.top], [area.left - GAP - w, area.top]].map(inside)
    : [[(innerWidth - w) / 2, (innerHeight - hgt) / 2]];
  const hidden = ([left, top]) => (area ? Math.max(0, Math.min(left + w, area.right) - Math.max(left, area.left)) * Math.max(0, Math.min(top + hgt, area.bottom) - Math.max(top, area.top)) : 0);
  const [left, top] = spots.reduce((best, spot) => (hidden(spot) < hidden(best) ? spot : best));
  card.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
}

// After every change of the page: has the step been done, is the same thing still lit, and where is it now.
function place() {
  tour.soon = 0;
  const step = STEPS[tour.at];
  // A press inside the light may open another page. The tour goes with it, to that page's own step.
  const here = $('app').dataset.page;
  if (here !== step.page) {
    const there = STEPS.findIndex((other) => other.page === here);
    if (there !== -1) return go(there);
  }
  let targets = targetsOf(step);
  if (targets.length && tour.base === null) tour.base = step.note?.() ?? {};
  if (tour.base && !tour.isDone) {
    if (step.busy?.()) tour.sawBusy = true;
    if (step.done(tour)) {
      tour.isDone = true;
      step.settle?.();
      targets = targetsOf(step);
    }
  }
  // The box a question goes into may be drawn a moment after its page, and the questions to pick wait for it.
  const drawn = [tour.isDone, step.phase?.() ?? '', targets.length > 0, isShown(step.box?.())].join();
  if (drawn !== tour.drawn) {
    const wasDrawn = tour.drawn !== null;
    tour.drawn = drawn;
    fill();
    if (targets.length) tour.isHigh = reveal(targets);
    focusFor(step);
    // The step itself was read out when it began; what came of it, or its second half, is read out here.
    if (wasDrawn) tour.card.querySelector('[aria-live]').textContent = tour.isDone ? `Done. ${say(step.after)}` : say(step.text);
  }
  const area = areaOf(targets);
  drawHole(area);
  return drawCard(area);
}

const soon = () => {
  if (tour && !tour.soon) tour.soon = requestAnimationFrame(place);
};

// From a wide window to a phone or back, where the card sits changes, so the target is brought into view again.
const redock = () => {
  tour.drawn = null;
  soon();
};

/* ---------- the card ---------- */

// The page's own name and mark, as its header shows them, so the card never says something the page does not.
function where() {
  const mark = $('top').querySelector('.top-mark .icon');
  return [mark ? mark.cloneNode(true) : icon('sparkles', 16), $('top').querySelector('h1')?.textContent ?? ''];
}

// What the tour can do in the visitor's place: write one of the questions, or make the press.
function helps(step) {
  if (tour.isDone) return [];
  if (step.tries) {
    if (!isShown(step.box())) return [];
    return step.tries.map((words) => h('button', { type: 'button', class: 'tour-try', disabled: tour.isTyping, onclick: () => typeIn(words) }, icon('message-circle', 15), h('span', {}, words)));
  }
  return [h('button', { type: 'button', class: 'tour-try', onclick: () => step.act() }, icon('sparkles', 15), h('span', {}, 'Do it for me'))];
}

function fill() {
  const { at, card, isDone } = tour;
  const step = STEPS[at];
  const isLast = at === STEPS.length - 1;
  const [mark, name] = where();
  tour.root.dataset.page = step.page;
  tour.root.classList.toggle('tour-done', isDone);
  card.querySelector('.tour-mark').replaceChildren(mark);
  card.querySelector('.tour-where').textContent = name;
  card.querySelector('.tour-count').textContent = `${at + 1} of ${STEPS.length}`;
  card.querySelectorAll('.tour-bar i').forEach((bit, i) => { bit.className = i < at ? 'past' : i === at ? 'now' : ''; });
  card.querySelector('#tour-title').textContent = step.title;
  card.querySelector('#tour-text').textContent = say(isDone ? step.after : step.text);
  card.querySelector('.tour-tries').replaceChildren(...helps(step));
  card.querySelector('.tour-back').hidden = at === 0;
  const next = card.querySelector('.tour-next');
  next.className = `${isDone ? 'main go' : 'quiet'} tour-next`;
  next.textContent = isDone ? (isLast ? 'Finish' : 'Next') : isLast ? 'Close' : 'Skip';
}

// Writes the words into the page's own box the way a hand would and sends them, so it is seen where a question goes.
async function typeIn(words) {
  const { at } = tour;
  const box = STEPS[at].box();
  if (!isShown(box) || tour.isTyping) return;
  tour.isTyping = true;
  fill();
  box.focus({ preventScroll: true });
  for (let end = CALM.matches ? words.length : 1; end <= words.length; end += 1) {
    // The visitor may have closed the tour or moved on while the words were being written.
    if (!tour || tour.at !== at || !box.isConnected) break;
    box.value = words.slice(0, end);
    box.dispatchEvent(new Event('input', { bubbles: true }));
    if (end < words.length) await pause(KEY_MS);
  }
  if (!tour) return;
  tour.isTyping = false;
  if (tour.at !== at) return;
  if (box.isConnected) box.form.requestSubmit();
  fill();
}

// On a wide window the box to type in is ready at once. Once a step is done, Enter goes on to the next.
function focusFor(step) {
  if (tour.isDone) return tour.card.querySelector('.tour-next').focus({ preventScroll: true });
  // Hands already at work in the card or in what is lit are left alone.
  if ([tour.card, ...targetsOf(step)].some((el) => el.contains(document.activeElement))) return null;
  const box = DOCKED.matches ? null : step.box?.();
  return (isShown(box) ? box : tour.card).focus({ preventScroll: true });
}

function build() {
  const bar = h('div', { class: 'tour-bar', 'aria-hidden': 'true' }, ...STEPS.map((step) => h('i', { 'data-page': step.page })));
  // Not a modal dialog: the page inside the light is meant to be used.
  const card = h('section', { class: 'tour-card', role: 'dialog', 'aria-labelledby': 'tour-title', 'aria-describedby': 'tour-text', tabindex: '-1' },
    h('header', { class: 'tour-head' }, h('span', { class: 'tour-mark' }), h('span', { class: 'tour-where' }), h('span', { class: 'tour-count' }),
      h('button', { type: 'button', class: 'bare tour-close', 'aria-label': 'Close the tour', onclick: close }, icon('x', 16))),
    bar,
    h('div', { class: 'tour-title' }, h('span', { class: 'tour-check' }, icon('circle-check', 19)), h('h2', { id: 'tour-title' })),
    h('p', { id: 'tour-text' }),
    h('div', { class: 'tour-tries' }),
    h('footer', { class: 'tour-foot' },
      h('button', { type: 'button', class: 'plain tour-back', onclick: () => go(tour.at - 1) }, 'Back'),
      h('button', { type: 'button', class: 'quiet tour-next', onclick: () => (tour.at === STEPS.length - 1 ? close() : go(tour.at + 1)) }, 'Skip')),
    h('p', { class: 'unseen', 'aria-live': 'polite' }));
  const block = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  block.setAttribute('class', 'tour-block');
  block.setAttribute('aria-hidden', 'true');
  block.append(document.createElementNS('http://www.w3.org/2000/svg', 'path'));
  const hole = h('div', { class: 'tour-hole' });
  return { root: h('div', { class: 'tour' }, block, hole, card), card, block, hole };
}

/* ---------- moving ---------- */

function go(at) {
  if (at < 0 || at >= STEPS.length) return null;
  const step = STEPS[at];
  // Going to a page draws it afresh and takes the focus to it, so only when it is another page.
  if ($('app').dataset.page !== step.page || isPanelOpen()) store.go(step.page);
  // The focus leaves the card, so the new step puts it where that step needs it.
  if (tour.card.contains(document.activeElement)) document.activeElement.blur();
  Object.assign(tour, { at, drawn: null, base: null, isHigh: false, isDone: false, sawBusy: false, tapped: false, isTyping: false });
  tour.card.querySelector('[aria-live]').textContent = `${at + 1} of ${STEPS.length}. ${step.title}. ${say(step.text)}`;
  return place();
}

// Focus stays in what is lit and in the card.
function keepFocus(event) {
  const inside = [...targetsOf(STEPS[tour.at]), tour.card].flatMap((el) => [...el.querySelectorAll('button, textarea, input, select, a[href]')]).filter((el) => !el.disabled && isShown(el));
  if (!inside.length) return;
  const now = inside.indexOf(document.activeElement);
  const next = event.shiftKey ? (now <= 0 ? inside.length - 1 : now - 1) : (now === -1 || now === inside.length - 1 ? 0 : now + 1);
  event.preventDefault();
  inside[next].focus();
}

function onKey(event) {
  if (event.key === 'Escape') {
    event.preventDefault();
    close();
  } else if (event.key === 'Tab') {
    keepFocus(event);
  } else if (tour.card.contains(event.target) && (event.key === 'ArrowRight' || event.key === 'ArrowLeft')) {
    go(tour.at + (event.key === 'ArrowRight' ? 1 : -1));
  }
}

// Seen before the page's own handler runs and redraws the line that was pressed.
function onTap(event) {
  const { tap } = STEPS[tour.at];
  if (!tap || !event.target.closest?.(tap)) return;
  tour.tapped = true;
  soon();
}

function close() {
  if (!tour) return;
  const { root, watch, back, soon: frame } = tour;
  cancelAnimationFrame(frame);
  watch.disconnect();
  removeEventListener('resize', soon);
  removeEventListener('scroll', soon, { capture: true });
  DOCKED.removeEventListener('change', redock);
  document.removeEventListener('keydown', onKey, { capture: true });
  document.removeEventListener('click', onTap, { capture: true });
  root.remove();
  tour = null;
  (back?.isConnected && back !== document.body ? back : $('page')).focus({ preventScroll: true });
}

function start() {
  if (tour) return go(0);
  tour = { ...build(), at: 0, back: document.activeElement, soon: 0, watch: new MutationObserver(soon) };
  document.body.append(tour.root);
  // Pages redraw themselves, and some fill in only once their machine answers: the light follows them, and each
  // redraw is also when a step may have been done.
  tour.watch.observe($('app'), { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'data-page', 'hidden'] });
  addEventListener('resize', soon);
  addEventListener('scroll', soon, { capture: true, passive: true });
  DOCKED.addEventListener('change', redock);
  document.addEventListener('keydown', onKey, { capture: true });
  document.addEventListener('click', onTap, { capture: true });
  return go(0);
}

/* ---------- when it starts ---------- */

function isFirstVisit() {
  try {
    if (localStorage.getItem(SEEN)) return false;
    localStorage.setItem(SEEN, new Date().toISOString());
  } catch (error) {
    console.warn(`The tour cannot remember it was seen, so it starts on every visit: ${error.message}`);
  }
  return true;
}

// The pages are drawn once the made-up state is in; until then there is nothing to show.
function whenReady(work) {
  if (!$('app').hidden) return work();
  const watch = new MutationObserver(() => {
    if ($('app').hidden) return;
    watch.disconnect();
    work();
  });
  return watch.observe($('app'), { attributes: true, attributeFilter: ['hidden'] });
}

if (IS_DEMO) {
  $('tour-start')?.addEventListener('click', () => whenReady(start));
  if (isFirstVisit()) whenReady(() => setTimeout(() => { if (!tour) start(); }, FIRST_WAIT_MS));
}
