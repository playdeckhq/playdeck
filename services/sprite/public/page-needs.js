import { meetingCard, meetingRow } from './meeting.js';
import { actionName, act, appOf, by, load, person, receiptWords, store, whyWords } from './store.js';
import { at, button, call, doing, h, icon, logo, plural, toast } from './ui.js';

const drafts = new Map(); // what the owner is typing over a held draft, kept across redraws
let chosen = null;

const dismissed = () => new Set(JSON.parse(localStorage.getItem('keep-asking') || '[]'));
const ideas = () => store.state.suggestions.map((s) => ({ ...s, id: JSON.stringify([s.rule, s.times]) })).filter((s) => !dismissed().has(s.id));
export const waiting = () => store.state.held.length + ideas().length;

const upper = (text) => text.charAt(0).toUpperCase() + text.slice(1);
const face = (r) => {
  const app = appOf(r);
  return h('span', { class: 'app-face' }, app ? logo(app, 18) : icon(r.actor === 'owner' ? 'user' : r.actor.startsWith('agent:') ? 'bot' : 'globe', 17));
};

export function heldCard(r) {
  if (r.action === 'meeting.set') return meetingCard(r);
  const box = h('textarea', { rows: Math.min(14, Math.max(4, Math.ceil(r.words.length / 64))), 'aria-label': 'What will be sent' });
  box.value = drafts.get(r.id) ?? r.words;
  const isChanged = () => box.value.trim() !== r.words.trim();
  const yes = h('button', { class: 'main', type: 'button' });
  const hint = h('span', { class: 'soft' });
  const label = () => {
    yes.replaceChildren(icon('check', 15), isChanged() ? 'Approve my version' : 'Approve');
    hint.textContent = isChanged() ? 'It will learn from your change' : '';
  };
  label();
  box.addEventListener('input', () => {
    drafts.set(r.id, box.value);
    label();
  });
  yes.addEventListener('click', doing(async () => {
    const { state: outcome, why, learned } = await call('/owner/approve', { id: r.id, ...(isChanged() && { words: box.value }) });
    drafts.delete(r.id);
    await load();
    store.changed();
    if (outcome !== 'done') toast(`It did not work: ${why}`, true);
    else toast(learned.length ? `Done. Learned: ${learned.map((f) => f.object).join('; ')}` : 'Done');
  }));
  return h('article', { class: 'held' },
    h('header', {}, face(r), h('div', {}, h('b', {}, upper(r.what)), h('small', {}, `${by(r.actor)}, ${at(r.at)}`)), h('span', { class: 'chip chip-amber' }, 'Waits for you')),
    r.about ? h('blockquote', {}, r.about) : null,
    h('label', { class: 'field' }, h('span', {}, 'What it will send'), box),
    h('footer', {}, yes, button('Decline', { onclick: doing(async () => { drafts.delete(r.id); await act('/owner/decline', { id: r.id }, 'Declined'); }) }), hint),
    h('p', { class: 'held-why' }, icon('shield-check', 14), `Asked because ${whyWords(r.why)}`));
}

function ideaCard({ id, rule, times }) {
  const isYes = rule.effect === 'allow';
  return h('article', { class: 'idea' }, h('span', { class: 'app-face' }, icon('lightbulb', 17)),
    h('div', {}, h('b', {}, isYes ? 'Let it do this alone?' : 'Stop asking about this?'), h('p', {}, `You said ${isYes ? 'yes' : 'no'} ${times} times in a row to "${actionName(rule.action)}" for ${person(rule.actor)}.`),
      h('div', { class: 'row' },
        button(isYes ? 'Yes, alone from now on' : 'Yes, never', { look: 'main', onclick: doing(() => act('/owner/rules', { rules: [...store.state.rules.filter((r) => !(r.action === rule.action && r.actor === rule.actor)), rule] }, 'Rule saved')) }),
        button('Keep asking me', { onclick: () => { localStorage.setItem('keep-asking', JSON.stringify([...dismissed(), id])); store.changed(); } }))));
}

const HOW = [
  ['message-circle', 'Someone writes', 'An issue, a mail, or your public page.'],
  ['pencil', 'It drafts your answer', 'In your words, from what you let it know.'],
  ['hand', 'You decide here', 'Approve, change or decline. A change teaches it.'],
];

// What came of earlier drafts, so the page says something when nothing waits, and beside a draft that does.
function lately(most = 6) {
  const decided = store.state.receipts.last.filter((r) => ['done', 'declined', 'refused', 'failed'].includes(r.kind)).slice(0, most);
  if (!decided.length) return null;
  return h('section', {}, h('h2', { class: 'sub' }, 'Decided lately'), h('ul', { class: 'list' }, ...decided.map((r) => {
    const { text, chip, tone, app, mark } = receiptWords(r);
    return h('li', {}, h('span', { class: 'app-face' }, app ? logo(app, 18) : icon(mark, 17)), h('div', {}, h('p', {}, text), h('small', {}, `${r.detail?.actor ? `${by(r.detail.actor)}, ` : ''}${at(r.at)}`)), h('span', { class: `chip ${tone ? `chip-${tone}` : ''}` }, chip));
  })));
}

export function drawNeeds() {
  const { held, notes, settings } = store.state;
  const list = ideas();
  const notesBox = notes.length ? h('section', {}, h('h2', { class: 'sub' }, `Notes left for you (${notes.length})`), h('ul', { class: 'list' }, ...notes.map((n) => h('li', {},
    h('span', { class: 'app-face' }, icon(n.from === 'reminder' ? 'alarm-clock' : 'file-text', 17)),
    h('div', {}, h('p', {}, n.note), h('small', {}, `${person(n.from)}, ${at(n.at)}`)),
    button('Done', { look: 'plain', mark: 'check', onclick: doing(() => act('/owner/note-done', { at: n.at })) }))))) : null;

  if (!held.length) {
    return h('div', { class: 'column' },
      ...list.map(ideaCard),
      h('section', { class: 'card how' }, h('p', { class: 'good' }, icon('check', 16), 'Nothing is waiting for you.'),
        h('ol', {}, ...HOW.map(([mark, head, text]) => h('li', {}, h('span', { class: 'how-mark' }, icon(mark, 20)), h('b', {}, head), h('p', {}, text)))),
        settings.watching && settings.repos.length ? h('p', { class: 'soft' }, `Watching ${plural(settings.repos.length, 'repository', 'repositories')}: ${settings.repos.join(', ')}`) : h('div', { class: 'row' }, button('Give it a repository', { look: 'main', mark: 'git-branch', onclick: () => store.go('apps') }), button('Open the public page', { mark: 'globe', onclick: () => store.go('public') }))),
      notesBox,
      lately());
  }
  const now = held.find((r) => r.id === chosen) ?? held[0];
  return h('div', { class: 'split' },
    h('div', { class: 'split-list', 'data-keep': 'needs' }, h('h2', { class: 'sub' }, `${held.length} waiting`),
      h('ul', { class: 'asks' }, ...held.map((r) => h('li', {}, h('button', { type: 'button', 'aria-current': r === now ? 'true' : false, onclick: () => { chosen = r.id; store.changed(); } }, face(r), h('span', {}, ...(r.action === 'meeting.set' ? meetingRow(r) : [h('b', {}, upper(r.what)), h('small', {}, `${person(r.actor)}, ${at(r.at)}`)])))))),
      h('section', { class: 'how-steps' }, h('h2', { class: 'sub' }, 'How a draft gets here'), h('ol', {}, ...HOW.map(([mark, head, text]) => h('li', {}, h('span', { class: 'how-mark' }, icon(mark, 17)), h('div', {}, h('b', {}, head), h('p', {}, text))))))),
    h('div', { class: 'split-main', 'data-keep': 'held' }, heldCard(now), ...list.map(ideaCard), h('div', { class: 'needs-more' }, notesBox, lately(4))));
}
