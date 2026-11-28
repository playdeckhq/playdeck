import { usePasskey } from './keys.js';
import { store } from './store.js';
import { at, blank, button, call, doing, h, icon, loading, thinking, toast } from './ui.js';

const FRESH_MS = 30_000;

let saves = null;
let asking = false;
let leaving = null;
let question = '';
let dinner = null;

function readSaves({ force = false } = {}) {
  if (asking || (!force && saves && Date.now() - saves.seen < FRESH_MS)) return;
  asking = true;
  call('/owner/saves')
    .then((answer) => { saves = { ...answer, seen: Date.now() }; })
    .catch((error) => { saves = { problem: error.message, seen: Date.now() }; })
    .finally(() => { asking = false; store.changed(); });
}

// What made the save point, from the words it was made with.
function kindOf({ comment = '', auto }) {
  if (auto) return ['grey', 'Fly.io saved it by itself'];
  if (/^initial checkpoint$/i.test(comment)) return ['grey', 'When its computer was made'];
  // Fly.io makes this one itself at every restore, named "pre-restore" and the time.
  if (/^pre-restore\b/i.test(comment)) return ['pink', 'Fly.io kept the present as it went back'];
  if (/^Nightly/i.test(comment)) return ['green', 'Its own save, once a day'];
  if (/^Before going back/i.test(comment)) return ['pink', 'The present, kept before it went back'];
  if (/^Before: (a )?new (recovery )?key/i.test(comment)) return ['violet', 'Before you made a new key'];
  if (/^Before: (a )?deploy/i.test(comment)) return ['grey', 'Before new code came onto the machine'];
  if (/^Before:/i.test(comment)) return ['blue', 'Right before it acted for you'];
  return ['amber', 'You saved it'];
}

export const titleOf = (comment = '') => (comment === 'initial checkpoint' ? 'First start' : /^pre-restore\b/i.test(comment) ? 'As it went back' : comment || 'Saved');

async function goBack(point) {
  const { challenge, passkeys } = await call('/owner/challenge');
  const { answer } = await usePasskey({ challenge, passkeys });
  await call('/owner/go-back', { point: point.id, ...answer });
  leaving = point.id;
  store.changed();
}

function row(point) {
  const [tone, why] = kindOf(point);
  const isOpen = leaving === `ask:${point.id}`;
  return h('li', { class: `save save-${tone}` },
    h('i', { class: 'save-dot' }),
    h('div', {}, h('b', {}, titleOf(point.comment)), point.comment === 'Saved by you' ? null : h('small', {}, why), h('small', { class: 'save-when' }, `${at(point.at)}, ${point.id}`)),
    point.blocked ? h('span', { class: 'chip', title: 'Going back would bring the old key back' }, icon('lock', 13), point.blocked)
      : isOpen ? null : button('Go back', { mark: 'lock', onclick: () => { leaving = `ask:${point.id}`; store.changed(); } }),
    isOpen ? h('div', { class: 'save-warn' },
      h('p', {}, 'The whole computer goes back to this moment and starts again. Memory locks, receipts after it are rolled back, and facts you made it forget since then come back. The present is saved first, so you can return.'),
      h('div', { class: 'row' },
        button('Use my passkey to go back', { look: 'main', mark: 'rotate-ccw', onclick: doing(() => goBack(point)) }),
        button('Stay here', { onclick: () => { leaving = null; store.changed(); } }))) : null);
}

function timeline() {
  const save = doing(async () => {
    await call('/owner/save', { comment: 'Saved by you' });
    toast('Saved');
    readSaves({ force: true });
  });
  return h('section', { class: 'card saves' },
    h('header', {}, h('h2', {}, 'The whole computer, saved'), button('Save now', { mark: 'save', onclick: save })),
    saves.points.length ? h('ul', { class: 'save-list' }, ...saves.points.map(row)) : blank('layers', 'No save points yet', 'One is made before each thing it does for you, and once a day.'),
    h('p', { class: 'soft' }, 'A save point keeps the disk: your memory stays sealed inside it. Fly.io keeps them; Forget does not reach into old ones.'));
}

const selfName = (self, i) => (i === 0 ? 'You, today' : `You on ${new Date(self.at).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`);

function table() {
  const box = h('input', { type: 'text', maxlength: 300, placeholder: 'What do you work on?', 'aria-label': 'A question for its past selves' });
  box.value = question;
  box.addEventListener('input', () => { question = box.value; });
  const ask = doing(async () => {
    const text = box.value.trim() || 'What do you work on?';
    dinner = { question: text, selves: null };
    store.changed();
    try {
      const { selves } = await call('/owner/dinner', { question: text });
      dinner = { question: text, selves };
    } catch (error) {
      dinner = null;
      throw error;
    } finally {
      store.changed();
    }
  });
  const seats = dinner?.selves ?? null;
  return h('section', { class: 'card dinner' },
    h('header', {}, h('span', { class: 'stat-mark' }, icon('utensils', 17)), h('h2', {}, 'Family dinner')),
    h('p', { class: 'soft' }, 'Ask once and its past selves answer, each from the facts you had made public by its day.'),
    h('form', { class: 'row dinner-ask', onsubmit: ask }, box, button('Ask them', { look: 'main', type: 'submit' })),
    dinner ? h('p', { class: 'dinner-q' }, dinner.question) : null,
    dinner && !seats ? thinking('They are thinking') : null,
    seats ? h('ul', { class: 'seats' }, ...seats.map((self, i) => h('li', { class: `seat seat-${i % 4}` },
      h('img', { src: '/replica/app/face.svg', width: 40, height: 40, alt: '' }),
      h('div', {}, h('b', {}, selfName(self, i)), h('p', { class: self.error ? 'bad' : '' }, self.error ? `Could not answer: ${self.error}` : self.answer))))) : null);
}

export function drawSaves() {
  if (leaving && !leaving.startsWith('ask:')) {
    return blank('rotate-ccw', 'Going back', 'The machine is starting again from that save point. Sign in once it is back, in about a minute.', button('Reload', { look: 'main', onclick: () => location.reload() }));
  }
  readSaves();
  if (!saves) return loading('Asking the machine');
  if (saves.problem) return blank('layers', 'The machine did not answer', saves.problem, button('Ask again', { onclick: () => readSaves({ force: true }) }));
  if (!saves.available) return blank('layers', 'Only on a Sprite', 'Save points are made by Fly.io, so this copy has none.');
  return h('div', { class: 'two two-even saves-page' }, timeline(), table());
}
