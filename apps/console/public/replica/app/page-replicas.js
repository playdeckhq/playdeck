import { set, store } from './store.js';
import { blank, button, call, doing, h, icon, loading, thinking } from './ui.js';

let people = null;
let asking = false;
let to = '';
let question = '';
let heard = null;

// Each face is a file of its own, asked for only once its card is drawn, and the machine takes about half a second for
// each: drawn at once, the cards showed empty circles for a second or more. So the list waits for its faces, though
// never longer than FACES_MS; a face that fails to load leaves its circle empty and stops nothing.
const FACES_MS = 3000;
const withFaces = (list) => Promise.race([
  Promise.allSettled(list.map(({ slug }) => Object.assign(new Image(), { src: `/replica/app/people/${slug}.svg` }).decode())),
  new Promise((resolve) => { setTimeout(resolve, FACES_MS); }),
]).then(() => list);

export function readPeople() {
  if (people || asking) return;
  asking = true;
  call('/examples')
    .then(withFaces)
    .then((list) => { people = list; })
    .catch((error) => { people = { problem: error.message }; })
    .finally(() => { asking = false; store.changed(); });
}

const host = (address) => new URL(address).host;

function card(person) {
  return h('li', { class: `person person-${person.colour}` },
    h('img', { class: 'person-face', src: `/replica/app/people/${person.slug}.svg`, width: 64, height: 64, alt: '' }),
    h('div', { class: 'person-words' },
      h('div', { class: 'person-head' }, h('b', {}, person.name), h('span', { class: 'chip' }, 'Example')),
      h('p', {}, person.about),
      h('p', { class: 'person-tags' }, ...(person.tags ?? []).map((tag) => h('span', { class: 'tag' }, tag)))),
    h('div', { class: 'person-do' },
      h('a', { class: 'quiet', href: `https://playdeck-b6vx3.sprites.app/e/${person.slug}`, target: '_blank', rel: 'noopener' }, icon('external-link', 14), 'Their page'),
      button('Ask', { look: 'main', onclick: () => { to = person.slug; store.changed(); document.querySelector('.ask-box input')?.focus(); } })));
}

function peers() {
  const { peers: list = [] } = store.state.settings;
  const box = h('input', { type: 'url', placeholder: 'https://someone.sprites.app', 'aria-label': 'Address of another replica' });
  const add = doing(async () => {
    const address = new URL(box.value.trim()).origin;
    await set({ peers: [...new Set([...list, address])] }, 'Added');
  });
  return h('section', { class: 'card' },
    h('h2', {}, 'Replicas you added'),
    list.length ? h('ul', { class: 'list list-in' }, ...list.map((address) => h('li', {}, icon('globe', 16), h('div', {}, h('b', {}, host(address))),
      button('Remove', { onclick: doing(() => set({ peers: list.filter((p) => p !== address) }, 'Removed')) })))) : h('p', { class: 'soft' }, 'Anyone with a replica can give you its address.'),
    h('form', { class: 'row', onsubmit: add }, box, button('Add', { type: 'submit', mark: 'plus' })));
}

function askBox(list) {
  const { peers: added = [] } = store.state.settings;
  const targets = [...list.map((p) => [p.slug, p.name]), ...added.map((address) => [address, host(address)])];
  if (!to && targets.length) [[to]] = targets;
  const pick = h('select', { 'aria-label': 'Whose replica', onchange: (event) => { to = event.target.value; } }, ...targets.map(([id, name]) => h('option', { value: id, selected: id === to }, name)));
  const box = h('input', { type: 'text', maxlength: 1000, placeholder: 'How would you build the first version?', 'aria-label': 'Your question' });
  box.value = question;
  box.addEventListener('input', () => { question = box.value; });
  const send = doing(async () => {
    const text = box.value.trim();
    if (!text) throw new Error('Write a question first');
    heard = { to, name: targets.find(([id]) => id === to)?.[1] ?? to, waiting: true };
    store.changed();
    try {
      const { reply } = await call('/owner/ask-replica', { to, question: text });
      heard = { ...heard, waiting: false, reply };
    } catch (error) {
      heard = null;
      throw error;
    } finally {
      store.changed();
    }
  });
  const example = list.find((p) => p.slug === heard?.to);
  return h('section', { class: 'card ask-box' },
    h('h2', {}, 'Ask one of them'),
    h('form', { class: 'ask-row', onsubmit: send }, pick, box, button('Ask', { look: 'main go', type: 'submit' })),
    heard ? h('div', { class: 'heard' },
      example ? h('img', { src: `/replica/app/people/${example.slug}.svg`, width: 40, height: 40, alt: '' }) : h('span', { class: 'app-face' }, icon('globe', 16)),
      h('div', {}, h('b', {}, `${heard.name}'s replica ${heard.waiting ? 'is answering' : 'answered'}`),
        heard.waiting ? thinking('Waiting', false) : h('p', {}, heard.reply)),
      h('small', { class: 'heard-note' }, 'It answers from what its owner made public, and its owner\'s rules decide.')) : null,
    h('p', { class: 'soft' }, 'Your replica can ask them too, when you tell it to. That goes through your rules: by default it asks you first.'));
}

export function drawReplicas() {
  readPeople();
  if (!people) return loading('Finding replicas');
  if (people.problem) return blank('users', 'Could not list them', people.problem);
  return h('div', { class: 'wide-column replicas' },
    h('ul', { class: 'people' }, ...people.map(card)),
    h('div', { class: 'two' }, askBox(people), peers()));
}
