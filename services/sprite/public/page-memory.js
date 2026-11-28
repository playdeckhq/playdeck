import { keyToKeep } from './arrive.js';
import { drawGraph } from './graph.js';
import { fromProfiles } from './head-start.js';
import { fromRecovery, newKey, rewrap, toUrl64 } from './keys.js';
import { act, choiceOf, sentence, set, store } from './store.js';
import { at, blank, button, call, choices, doing, h, icon, logo, plural } from './ui.js';

const SOURCES = { owner: 'you said so', approval: 'from what you approved', decline: 'from what you declined', outsider: 'told by someone else' };
let filter = 'all';
let search = '';
let isWhole = false;
const FIRST = 14;

const siteOf = (from = '') => from.split('/')[0].replace(/^www\./, '');
const isStyle = (f) => f.relation === 'when writing';

function sourceMark(fact, size = 16) {
  const site = fact.source === 'profile' ? siteOf(fact.from) : '';
  const known = { 'github.com': 'github', 'linkedin.com': 'linkedin', 'x.com': 'x' }[site];
  if (known) return logo(known, size);
  return icon({ profile: 'globe', owner: 'message-circle', approval: 'check', decline: 'x', outsider: 'user' }[fact.source] ?? 'circle-dot', size);
}

const sourceName = (fact) => (fact.source === 'profile' ? siteOf(fact.from) : fact.source === 'owner' ? 'Told by you' : fact.source === 'approval' ? 'Your edits and yeses' : fact.source === 'decline' ? 'Your noes' : 'Others');

function factRow({ fact, isOpen }) {
  const from = fact.source === 'profile' ? `from ${fact.from}, you kept it` : SOURCES[fact.source];
  return h('li', {}, h('span', { class: `app-face from-${fact.source}` }, sourceMark(fact)),
    h('div', {}, h('p', {}, ...sentence(fact)), h('small', {}, `${from}${fact.times > 1 ? `, ${fact.times} times` : ''}, ${at(fact.last)}`)),
    h('div', { class: 'row-end' },
      h('button', { class: `pill ${isOpen ? 'pill-open' : ''}`, type: 'button', title: isOpen ? 'Anyone who asks may hear this. Press to close it.' : 'Only you hear this. Press to let anyone hear it.', onclick: doing(() => act('/owner/open', { id: fact.id, open: !isOpen }, isOpen ? 'Only you hear it now' : 'Anyone may hear it now')) }, icon(isOpen ? 'globe' : 'lock', 13), isOpen ? 'Anyone' : 'Only you'),
      h('button', { class: 'bare', type: 'button', title: 'Forget this', 'aria-label': 'Forget this', onclick: doing(() => act('/owner/forget', { id: fact.id }, 'Forgotten')) }, icon('trash', 15))));
}

function sources(facts) {
  const counts = new Map();
  facts.forEach((f) => {
    const name = sourceName(f);
    counts.set(name, { fact: f, count: (counts.get(name)?.count ?? 0) + 1 });
  });
  return h('ul', { class: 'sources' }, ...[...counts].sort((a, b) => b[1].count - a[1].count).map(([name, { fact, count }]) => h('li', { class: `from-${fact.source}` }, sourceMark(fact, 15), name, h('b', {}, String(count)))));
}

function teach() {
  const inputs = ['subject', 'relation', 'object'].map((name, i) => h('input', { name, required: true, maxlength: 160, placeholder: ['Emma', 'works at', 'Northwind'][i], 'aria-label': ['Who or what', 'Link', 'What'][i] }));
  return h('form', { class: 'card stack teach', onsubmit: doing(() => act('/owner/learn', Object.fromEntries(inputs.map((i) => [i.name, i.value])), 'Learned')) },
    h('b', {}, 'Teach it one thing'), h('div', { class: 'triple' }, ...inputs), button('Teach', { look: 'main', mark: 'plus', type: 'submit' }));
}

/* ---------- a new key ---------- */

let fresh = null;

async function startNewKey(pasted) {
  const key = newKey();
  const used = pasted ? { key: pasted, id: null, wrapped: null } : await rewrap(await call('/owner/challenge'), key);
  if (!used.key) throw new Error('This passkey cannot hold the memory key. Use the recovery key below.');
  fresh = { ...used, newKey: key };
  store.changed();
}

function keyCard() {
  if (fresh) {
    return h('section', { class: 'card stack' }, h('b', {}, 'Your new recovery key'), h('p', { class: 'soft' }, 'The old one stops working when you press the button. Keep this one where you keep passwords, not in a note.'),
      ...keyToKeep(fresh.newKey, 'Use this key from now on', doing(async () => {
        await act('/owner/new-key', { key: toUrl64(fresh.key), newKey: toUrl64(fresh.newKey), id: fresh.id, wrapped: fresh.wrapped, hours: Number(localStorage.getItem('hours') || 24) }, 'The old key opens nothing now');
        fresh = null;
        store.changed();
      })),
      button('Keep the old one', { look: 'plain', onclick: () => { fresh = null; store.changed(); } }));
  }
  const paste = h('input', { type: 'password', autocomplete: 'off', placeholder: 'Recovery key', 'aria-label': 'Recovery key' });
  return h('details', { class: 'card fold' }, h('summary', {}, icon('key-round', 16), h('b', {}, 'Recovery key')),
    h('div', { class: 'stack' }, h('p', { class: 'soft' }, 'If someone may have seen it, make a new one. Everything is encrypted again and the old key opens nothing.'),
      button('Make a new key', { mark: 'refresh-cw', onclick: doing(() => startNewKey()) }),
      h('form', { class: 'row', onsubmit: doing(async () => {
        const key = fromRecovery(paste.value);
        if (!key) throw new Error('That is not a whole recovery key');
        await startNewKey(key);
      }) }, paste, button('With the old key', { type: 'submit' }))));
}

/* ---------- the page ---------- */

export function drawMemory() {
  const { memory, open } = store.state;
  const rows = [...(memory.unlocked ? memory.facts.map((fact) => ({ fact, isOpen: false })) : []), ...open.map((fact) => ({ fact, isOpen: true }))].reverse();
  const facts = rows.map((r) => r.fact);
  if (!memory.unlocked && !open.length) return h('div', { class: 'column' }, blank('lock', 'Memory is locked', 'Open it with your passkey on Today to read or change what it knows.', button('Go to Today', { look: 'main', onclick: () => store.go('today') })));

  const box = h('input', { type: 'search', placeholder: 'Search what it knows', 'aria-label': 'Search what it knows', autocomplete: 'off' });
  box.value = search;
  const list = h('ul', { class: 'list' });
  const fits = { all: () => true, mine: (r) => !r.isOpen, open: (r) => r.isOpen, style: (r) => isStyle(r.fact) };
  const fill = () => {
    const words = search.toLowerCase();
    const shown = rows.filter(fits[filter]).filter(({ fact }) => `${fact.subject} ${fact.relation} ${fact.object} ${fact.from ?? ''}`.toLowerCase().includes(words));
    const rest = isWhole ? 0 : Math.max(0, shown.length - FIRST);
    list.replaceChildren(...(shown.length ? [...shown.slice(0, shown.length - rest).map(factRow), rest ? h('li', { class: 'none' }, button(`Show ${rest} more`, { onclick: () => { isWhole = true; fill(); } })) : null].filter(Boolean) : [h('li', { class: 'none' }, filter === 'open' ? 'Nothing is open. Visitors get "I do not know" and can leave you a note.' : 'Nothing like that.')]));
  };
  box.addEventListener('input', () => {
    search = box.value;
    fill();
  });
  fill();
  const pick = (id) => {
    filter = id;
    store.changed();
  };
  const tell = (fact) => {
    search = fact.object;
    filter = 'all';
    store.changed();
    document.querySelector('.page-memory .list')?.scrollIntoView({ block: 'center' });
  };
  const count = (id) => rows.filter(fits[id]).length;
  const drawn = facts.filter((f) => !choiceOf(f.relation));
  return [
    h('div', { class: 'wide-column' },
      drawn.length ? h('section', { class: 'card map-card' }, h('header', {}, sources(facts), h('span', { class: `chip ${memory.unlocked ? 'chip-green' : ''}` }, icon(memory.unlocked ? 'lock-open' : 'lock', 13), `${plural(facts.length, 'fact')}, encrypted on disk with your key`)), h('div', { class: 'map-box' }, drawGraph(drawn, { onPick: tell }))) : null,
      h('div', { class: 'two' },
        h('section', { class: 'facts' },
          h('div', { class: 'tools' }, h('label', { class: 'search' }, icon('search', 15), box), choices('Which facts', [['all', 'All', count('all')], ['mine', 'Only you', count('mine')], ['open', 'Anyone', count('open')], ['style', 'How you write', count('style')]], filter, pick, 'seg-plain')),
          list),
        h('aside', { class: 'stack side-cards' }, memory.unlocked ? teach() : null, memory.unlocked ? fromProfiles() : null, memory.unlocked ? leaveOut() : null, memory.unlocked ? keyCard() : null))),
  ];
}

function leaveOut() {
  const names = h('input', { maxlength: 400, placeholder: 'Separate with commas', 'aria-label': 'Names to leave out' });
  names.value = store.state.settings.leaveOut.join(', ');
  return h('form', { class: 'card stack', onsubmit: doing(() => set({ leaveOut: names.value.split(',').map((n) => n.trim()).filter(Boolean) })) }, h('b', {}, 'Names to leave out'), h('p', { class: 'soft' }, 'It does not read them in, learn them or bring them up, and words with one in wait for your yes.'), names, button('Save names', { type: 'submit' }));
}
