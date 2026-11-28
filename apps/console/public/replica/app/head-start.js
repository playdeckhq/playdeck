import { hasApp, load, sentence, store } from './store.js';
import { SignedOut, button, call, doing, grid, h, icon, logo } from './ui.js';

const PROFILES = [
  ['github', 'GitHub', 'github.com/you', false],
  ['linkedin', 'LinkedIn', 'linkedin.com/in/you', true],
  ['x', 'X', 'x.com/you', true],
  ['page', 'A page of yours', 'your-site.com', false],
];

// One row for each profile, read at the same time, each with its own result.
export function profileForm() {
  const ready = hasApp('apify');
  const rows = PROFILES.map(([kind, label, placeholder, needsReader]) => {
    const off = needsReader && !ready;
    const input = h('input', { name: kind, placeholder: off ? 'Needs the profile reader' : placeholder, maxlength: 300, autocomplete: 'off', spellcheck: 'false', disabled: off, 'aria-label': label });
    const row = { kind, input, result: h('div', { class: 'found' }) };
    const mark = kind === 'page' ? icon('globe', 18) : logo(kind, 18);
    return { ...row, el: h('label', { class: 'field-row' }, h('span', {}, mark, label), input) };
  });
  return h('form', { class: 'stack', onsubmit: doing(async () => {
    const asked = rows.filter((r) => r.input.value.trim());
    if (!asked.length) throw new Error('Put in at least one');
    await Promise.all(asked.map(readOne));
  }) },
  ...rows.map((r) => h('div', { class: 'read-row' }, r.el, r.result)),
  ready ? null : h('p', { class: 'soft' }, 'For LinkedIn and X, connect a profile reader in the Sprites dashboard. A reading costs a cent or two there.'),
  button('Read them', { look: 'main', mark: 'scan-search', type: 'submit', wide: true }));
}

async function readOne(row) {
  const { kind, input, result } = row;
  const started = Date.now();
  const note = h('span', {}, 'Reading');
  result.replaceChildren(h('p', { class: 'working' }, grid(), note));
  const tick = setInterval(() => { note.textContent = `Reading, ${Math.round((Date.now() - started) / 1000)} s`; }, 1000);
  let found;
  try {
    found = await call('/owner/read-profile', { kind, value: input.value.trim() });
  } catch (error) {
    if (error instanceof SignedOut) throw error;
    result.replaceChildren(h('p', { class: 'row' }, h('span', { class: 'chip chip-red' }, error.message), button('Try again', { look: 'plain', mark: 'refresh-cw', onclick: doing(() => readOne(row)) })));
    return;
  } finally {
    clearInterval(tick);
  }
  const ticks = [
    ...found.facts.map((fact) => ({ fact, label: sentence(fact) })),
    ...found.habits.map((habit) => ({ habit, label: ['When you write: ', h('b', {}, habit)] })),
  ].map((t) => ({ ...t, box: h('input', { type: 'checkbox', checked: true }) }));
  if (!ticks.length) {
    result.replaceChildren(h('p', { class: 'soft' }, found.leftOut ? 'Nothing but names you asked to leave out.' : 'Nothing it could be sure of.'));
    return;
  }
  const keep = button('', { look: 'main', onclick: doing(async () => {
    const picked = ticks.filter((t) => t.box.checked);
    const { kept } = await call('/owner/keep-profile', { from: found.from, facts: picked.flatMap((t) => t.fact ?? []), habits: picked.flatMap((t) => t.habit ?? []) });
    result.replaceChildren(h('p', { class: 'chip chip-green' }, icon('check', 13), `Kept ${kept} from ${found.from}`));
    await load();
    store.changed({ rail: true });
  }) });
  const label = () => {
    const count = ticks.filter((t) => t.box.checked).length;
    keep.textContent = `Keep ${count}`;
    keep.disabled = !count;
  };
  ticks.forEach((t) => t.box.addEventListener('change', label));
  label();
  result.replaceChildren(
    h('ul', { class: 'ticks' }, ...ticks.map((t) => h('li', {}, h('label', { class: 'check' }, t.box, h('span', {}, ...t.label))))),
    found.note ? h('p', { class: 'soft' }, found.note) : '',
    h('div', { class: 'row' }, keep, button('Keep nothing', { look: 'plain', onclick: () => result.replaceChildren() })),
  );
}

// Kept between redraws of the page, which would otherwise throw away what was found before the owner has picked.
let box = null;
export function fromProfiles() {
  box ??= h('details', { class: 'card fold' }, h('summary', {}, icon('scan-search', 16), h('b', {}, 'Read a profile of mine')), profileForm());
  return box;
}
