import { titleOf } from './page-saves.js';
import { apps, load, store, wakeWords } from './store.js';
import { at, blank, button, call, doing, h, icon, lasting, loading, logo, plural, svg, toast } from './ui.js';

const DAY_MS = 86_400_000;
const DAYS = 7;
// The machine is asked again only this often: each look runs a command on the Sprite.
const FRESH_MS = 30_000;

let machine = null;
let asking = false;
// The secret for GitHub is on screen once, right after it is made; after that only GitHub and the machine have it.
let shownSecret = null;
// 'new' or 'off' while the owner is asked to confirm: either one stops the webhook already set up on GitHub.
let hookSure = null;
// The page is drawn again from nothing on every change, so the fold of webhook settings is remembered here.
let isSettingsOpen = false;

export function readMachine({ force = false } = {}) {
  if (asking || (!force && machine && Date.now() - machine.seen < FRESH_MS)) return;
  asking = true;
  call('/owner/machine')
    .then((answer) => { machine = { ...answer, seen: Date.now() }; })
    .catch((error) => { machine = { problem: error.message, seen: Date.now() }; })
    .finally(() => { asking = false; store.changed(); });
}

export const lastMachine = () => machine;

const size = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`);

const unsaid = (title) => h('section', { class: 'card' }, h('h2', {}, title), h('p', { class: 'soft' }, 'The machine did not say this time.'));

function ring(label, usage, tone) {
  if (!usage) return unsaid(label);
  const { used, total } = usage;
  const share = total ? Math.min(1, used / total) : 0;
  const around = 2 * Math.PI * 26;
  return h('section', { class: `card gauge gauge-${tone}` }, h('h2', {}, label),
    h('div', { class: 'gauge-ring' },
      svg('svg', { viewBox: '0 0 64 64', width: '104', height: '104', 'aria-hidden': 'true' },
        svg('circle', { cx: '32', cy: '32', r: '26', class: 'gauge-track' }),
        svg('circle', { cx: '32', cy: '32', r: '26', class: 'gauge-fill', 'stroke-dasharray': `${(share * around).toFixed(1)} ${around.toFixed(1)}` })),
      h('b', {}, `${Math.round(share * 100)}%`)),
    h('small', {}, `${size(used)} of ${size(total)}`));
}

// Where it slept, day by day, from the gaps in its own heartbeat. Time before the diary began is shown as not known.
function diary({ since, gaps = [] }) {
  const now = Date.now();
  const first = new Date();
  first.setHours(0, 0, 0, 0);
  first.setDate(first.getDate() - (DAYS - 1));
  const begun = since ? new Date(since).getTime() : now;
  const days = Array.from({ length: DAYS }, (_, i) => first.getTime() + i * DAY_MS);
  const bar = (start) => {
    const end = start + DAY_MS;
    const parts = [];
    const add = (from, to, kind) => {
      if (to <= from) return;
      const band = h('i', { class: `band band-${kind}` });
      // Set through the style object: the page's policy refuses style attributes.
      band.style.width = `${((to - from) / DAY_MS) * 100}%`;
      parts.push(band);
    };
    let cursor = start;
    add(cursor, Math.min(end, begun), 'unknown');
    cursor = Math.max(cursor, Math.min(end, begun));
    for (const gap of gaps) {
      const from = Math.max(new Date(gap.from).getTime(), cursor);
      const to = Math.min(new Date(gap.to).getTime(), end, now);
      if (to <= from) continue;
      add(cursor, from, 'awake');
      add(from, to, 'asleep');
      cursor = to;
    }
    add(cursor, Math.min(end, now), 'awake');
    return h('div', { class: 'day-bar' }, h('small', {}, new Date(start).toLocaleDateString([], { weekday: 'short' })), h('div', { class: 'bands' }, ...parts));
  };
  return h('section', { class: 'card diary' }, h('header', {}, h('h2', {}, 'Sleep diary'), h('small', {}, 'Awake and asleep over the last 7 days, from its own heartbeat')),
    h('div', { class: 'days' }, ...days.map(bar)),
    h('p', { class: 'legend' }, h('span', {}, h('i', { class: 'band-awake' }), 'Awake'), h('span', {}, h('i', { class: 'band-asleep' }), 'Asleep'), h('span', {}, h('i', { class: 'band-unknown' }), 'Before the diary began')));
}

function hero({ name, url, version, up }) {
  const { awake } = store.state;
  const facts = [
    awake.held ? ['eye', 'Kept awake, so it watches while you sleep'] : ['bed', 'Sleeps when no one writes, wakes when someone does'],
    ['hard-drive', 'Its disk stays, asleep or awake'],
    ['history', 'Saved before each thing it does for you'],
  ];
  return h('section', { class: 'card machine-hero' },
    h('span', { class: 'machine-mark' }, icon('server', 26)),
    h('div', { class: 'machine-name' }, h('b', {}, name || 'Its computer'), url ? h('a', { href: url, target: '_blank', rel: 'noopener' }, url.replace(/^https:\/\//, '')) : null,
      h('div', { class: 'pills' },
        h('span', { class: 'chip chip-green' }, h('i', { class: 'dot' }), 'Running'),
        h('span', { class: `chip ${awake.held ? 'chip-blue' : 'chip-amber'}` }, awake.held ? 'Kept awake' : 'Sleeps when idle'),
        version ? h('span', { class: 'chip chip-violet' }, `Version ${version}`) : null,
        up === null ? null : h('span', { class: 'chip' }, up < 60 ? 'Just started' : `Up ${lasting(Math.floor(up / 60))}`))),
    h('ul', { class: 'machine-facts' }, ...facts.map(([mark, text]) => h('li', {}, icon(mark, 16), text))));
}

const copy = (label, text) => button(label, { mark: 'copy', onclick: doing(async () => { await navigator.clipboard.writeText(text); toast('Copied'); }) });

// What goes into the form at GitHub: the repository's Settings, Webhooks, Add webhook. The address has a row of its
// own on the card, so only the panel that shows the secret once repeats it here.
const steps = (secret, address) => h('dl', { class: 'hook-steps' },
  address ? [h('dt', {}, 'Payload URL'), h('dd', {}, h('code', {}, address))] : null,
  h('dt', {}, 'Content type'), h('dd', {}, h('code', {}, 'application/json')),
  h('dt', {}, 'Secret'), h('dd', {}, secret),
  h('dt', {}, 'Events'), h('dd', {}, 'Let me select: Issues, Issue comments'));

async function makeSecret() {
  hookSure = null;
  shownSecret = (await call('/owner/hook-secret', {})).secret;
  await load();
  store.changed();
}

async function turnOff() {
  hookSure = null;
  await call('/owner/hook-off', {});
  // The switch can be pressed while a new secret is still on screen. Turned off, that secret opens nothing, so it goes.
  shownSecret = null;
  await load();
  store.changed();
  toast('GitHub can no longer wake it');
}

function hookQuestion() {
  const isNew = hookSure === 'new';
  return h('div', { class: 'hook-sure' },
    h('p', {}, isNew
      ? 'The webhooks on GitHub stop working until you paste the new secret into each of them.'
      : 'GitHub\'s calls will be refused, and it sees new issues only while it is awake.'),
    h('div', { class: 'row' },
      button(isNew ? 'Make a new secret' : 'Turn off', { look: 'main', onclick: doing(isNew ? makeSecret : turnOff) }),
      button('Keep it', { look: 'plain', onclick: () => { hookSure = null; store.changed(); } })));
}

function hookSwitch(isOn) {
  const flip = doing(async ({ target }) => {
    if (isOn) {
      // Turning off waits for a yes, so the switch goes on showing On until the owner gives it.
      target.checked = true;
      hookSure = 'off';
      store.changed();
      return;
    }
    try {
      await makeSecret();
    } catch (error) {
      target.checked = false;
      throw error;
    }
  });
  return h('label', { class: 'toggle' }, h('input', { type: 'checkbox', role: 'switch', 'aria-label': 'GitHub may wake it', checked: isOn, onchange: flip }));
}

function secretOnce(address) {
  return h('div', { class: 'key-once' },
    h('p', {}, h('b', {}, 'Add a webhook in each repository\'s settings on GitHub.'), ' The secret is shown this once; a lost one is replaced, not shown again.'),
    steps(h('code', { class: 'hook-secret' }, shownSecret), address),
    h('div', { class: 'row' }, copy('Copy secret', shownSecret), copy('Copy URL', address), button('Done', { look: 'plain', onclick: () => { shownSecret = null; store.changed(); } })));
}

// GitHub's calls about issues are let go while nothing is watched.
function hookNote() {
  const { watching, repos } = store.state.settings;
  if (watching && repos.length) return null;
  return h('p', { class: 'hook-note' }, icon('eye', 14), 'It looks only at the repositories listed on ', button('Connections', { look: 'linky', onclick: () => store.go('apps') }), ', while Watch them is on.');
}

function hookOff() {
  return h('div', { class: 'hook-off' },
    h('p', {}, 'Asleep it spends no credit, but it sees nothing new until something wakes it. Give GitHub a secret, and each new issue or comment wakes it at once.'),
    hookNote(),
    h('div', { class: 'row' }, button('Make a secret', { look: 'main', mark: 'key-round', onclick: doing(makeSecret) })));
}

// The server writes 0 for a call that found it already up, and a record without the figure counts the same.
const secondsAsleep = ({ asleepFor }) => (asleepFor > 0 ? asleepFor : 0);

// Rounded as wakeWords rounds it (store.js), so a wake reads the same here as among the receipts.
const sleepInWords = (seconds) => lasting(Math.round(seconds / 60));

// The server hands over only its newest few wakes (WAKES_SHOWN in src/hooks.js), so this says "the last" and never a
// total since the secret was made.
function wakeSummary(wakes, longest) {
  const isOnly = wakes.length === 1;
  const these = h('b', {}, isOnly ? 'the last wake' : `the last ${wakes.length} wakes`);
  if (!longest) return h('p', { class: 'hook-sum' }, 'It was already awake for ', these, '.');
  const asleep = h('b', {}, sleepInWords(longest));
  if (isOnly) return h('p', { class: 'hook-sum' }, 'Before ', these, ' it slept ', asleep, '.');
  return h('p', { class: 'hook-sum' }, 'Of ', these, ', the longest sleep before a call was ', asleep, '.');
}

function wakeRow(wake, longest) {
  const { what, slept } = wakeWords(wake);
  const seconds = secondsAsleep(wake);
  const share = longest ? seconds / longest : 0;
  // The words beside the bar say the same, so the bar is kept from being read out.
  const bar = h('div', { class: seconds ? 'hook-bar' : 'hook-bar hook-bar-none', 'aria-hidden': 'true' }, h('i', {}));
  // Set through the style object: the page's policy refuses style attributes.
  bar.style.setProperty('--w', `${(share * 100).toFixed(1)}%`);
  return h('li', {},
    h('div', { class: 'hook-who' }, h('span', { class: 'app-face' }, logo('github', 15)), h('div', {}, h('b', {}, what), h('small', {}, at(wake.at)))),
    bar,
    h('span', { class: 'hook-long' }, seconds ? `${sleepInWords(seconds)} asleep` : slept));
}

function wakeList(wakes) {
  if (!wakes.length) return [h('p', { class: 'soft' }, 'No call from GitHub yet.')];
  const longest = Math.max(...wakes.map(secondsAsleep));
  return [wakeSummary(wakes, longest), h('ul', { class: 'hook-slept' }, ...wakes.map((wake) => wakeRow(wake, longest)))];
}

function hookSettings(since) {
  const newSecret = hookSure === 'new'
    ? hookQuestion()
    : h('div', { class: 'row' }, button('New secret', { mark: 'key-round', onclick: () => { hookSure = 'new'; store.changed(); } }));
  return h('details', { class: 'hook-more', open: isSettingsOpen, ontoggle: ({ target }) => { isSettingsOpen = target.open; } },
    h('summary', {}, 'Webhook settings', icon('chevron-right', 14)),
    h('div', { class: 'stack' }, steps(`Made ${at(since)}, shown once`), newSecret));
}

function hookBody({ on, since, wakes }, address) {
  if (shownSecret) return secretOnce(address);
  if (!on) return hookOff();
  return [...wakeList(wakes), hookNote(), h('div', { class: 'hook-address' }, h('code', {}, address), copy('Copy URL', address)), hookSettings(since)];
}

// The Sprite pattern itself: asleep it costs nothing, and a request to its address wakes it.
function wakeCard() {
  const { hook } = store.state;
  // The made-up owner of /demo has no hook until the demo's state gives it one.
  if (!hook) return null;
  const subtitle = hook.on
    ? 'Asleep it spends no credit. A new issue or comment wakes it at once.'
    : 'Someone opens an issue or comments, GitHub calls this address, the Sprite wakes on the call, drafts a reply and naps again.';
  return h('section', { class: 'card hook-card' },
    h('header', {}, h('span', { class: 'hook-mark' }, icon('alarm-clock', 18)), h('div', {}, h('h2', {}, 'Wakes when GitHub calls'), h('small', {}, subtitle)), hookSwitch(hook.on)),
    hook.on && hookSure === 'off' ? hookQuestion() : null,
    hookBody(hook, `${location.origin}/hooks/github`));
}

function services(list) {
  if (!list) return unsaid('Services');
  return h('section', { class: 'card' }, h('h2', {}, 'Services'),
    h('ul', { class: 'service-list' }, ...list.map((s) => h('li', {},
      h('span', { class: 'app-face' }, icon(s.name === 'web' ? 'globe' : 'cpu', 16)),
      h('div', {}, h('b', {}, s.name === 'web' ? 'Web' : s.name), h('small', {}, s.since ? `Since ${at(s.since)}` : 'Not started')),
      h('span', { class: `chip ${s.status === 'running' ? 'chip-green' : 'chip-amber'}` }, s.status === 'running' ? 'Running' : s.status)))),
    h('p', { class: 'soft' }, 'Fly.io starts these again after every restart.'));
}

function saves(points) {
  if (!points) return unsaid('Save points');
  const { count, last } = points;
  return h('section', { class: 'card stat-card stat-amber' }, h('span', { class: 'stat-mark' }, icon('layers', 18)), h('small', {}, 'Save points'), h('b', {}, String(count)),
    h('p', { class: 'soft' }, last ? `Last: ${titleOf(last.comment)}, ${at(last.at)}` : 'None yet'),
    button('See them', { onclick: () => store.go('saves') }));
}

function reach() {
  const on = apps().filter((a) => a.on);
  return h('section', { class: 'card' }, h('h2', {}, 'Where it may go'),
    h('ul', { class: 'reach-list' }, h('li', {}, icon('bot', 16), 'Its model'), ...on.map((a) => h('li', {}, logo(a.id, 16), a.name))),
    h('p', { class: 'soft' }, 'It reaches your apps through Fly.io connectors. Their keys never come onto this machine.'));
}

export function drawMachine() {
  readMachine();
  if (!machine) return loading('Asking the machine');
  if (machine.problem) return blank('server', 'The machine did not answer', machine.problem, button('Ask again', { onclick: () => readMachine({ force: true }) }));
  if (!machine.available) return blank('server', 'Only on a Sprite', 'This copy is not running on a Fly.io Sprite, so there is no machine to show.');
  return h('div', { class: 'wide-column machine' },
    hero(machine),
    wakeCard(),
    h('div', { class: 'machine-grid' }, services(machine.services), ring('Disk', machine.disk, 'green'), ring('Memory', machine.memory, 'violet')),
    h('div', { class: 'machine-grid machine-grid-low' }, diary(machine.sleep), saves(machine.saves), reach()),
    h('p', { class: 'soft machine-foot' }, `Looked ${at(new Date(machine.seen).toISOString())}. ${machine.services ? `${plural(machine.services.length, 'service')} on one computer` : 'One computer'} that is yours alone.`));
}
