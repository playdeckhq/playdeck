import { profileForm } from './head-start.js';
import { fromRecovery, makePasskey, newKey, toRecovery, toUrl64, usePasskey } from './keys.js';
import { load } from './store.js';
import { $, button, call, doing, field, h, icon, toast } from './ui.js';

export const hoursToOpen = () => Number(localStorage.getItem('hours') || 24);

// The setup link carries the code after #, which browsers never send anywhere. It is taken out of the address at once.
const setupCode = /^#setup=([\w-]+)$/.exec(location.hash)?.[1] ?? null;
if (setupCode) history.replaceState(null, '', location.pathname);

const REPO = 'https://github.com/0xSY3/playdeck-replica';
const STEPS = ['You', 'Recovery key', 'Head start'];

export function brand(size = 24) {
  return [h('img', { src: '/replica/app/mark.svg', width: size, height: size, alt: '' }), h('span', { class: 'word' }, 'playdeck')];
}

const face = (look = '') => h('span', { class: `face-art ${look}` }, h('img', { src: '/replica/app/face.svg', alt: '' }));
const heading = (title, lede) => h('div', { class: 'gate-head' }, h('h1', {}, title), h('p', { class: 'soft' }, lede));
const aside = (title, points) => h('aside', { class: 'card gate-aside' }, h('b', {}, title), h('ul', {}, ...points.map((point) => h('li', {}, icon('check', 16), point))));

// Setup screens carry the steps across the top. The brand there is not a link: the setup code has already left the
// address, so a reload would lose it.
function gate(step, ...children) {
  $('app').hidden = true;
  $('gate').hidden = false;
  const top = step === null ? [] : [h('header', { class: 'gate-top' }, h('p', { class: 'brand' }, brand(24)),
    h('ol', { class: 'gate-steps', 'aria-label': 'Setup' }, ...STEPS.map((label, at) => h('li', { class: at < step ? 'done' : null, 'aria-current': at === step ? 'step' : null }, label))))];
  $('gate').replaceChildren(...top, h('main', { class: step === null ? 'gate-main gate-one' : 'gate-main' }, ...children));
  $('gate').querySelector('input:not([type=checkbox])')?.focus();
}

let enter = async () => {};
export const onEnter = (work) => { enter = work; };

export async function showGate() {
  const { enrolled } = await call('/owner/challenge');
  if (enrolled) showSignIn();
  else showSetup();
}

function showSignIn() {
  gate(null,
    h('section', { class: 'card gate-card' },
      h('p', { class: 'brand' }, brand(24)),
      heading('Welcome back', 'One touch signs you in. On most devices it opens the memory too.'),
      button('Sign in with my passkey', { look: 'main go', mark: 'key-round', wide: true, onclick: doing(signIn) }),
      h('div', { class: 'peek' }, face(), h('div', {}, h('b', {}, 'Your replica'), h('small', {}, 'Drafts wait here for your yes')), h('span', { class: 'chip chip-green' }, 'Asks before acting'))),
    h('nav', { class: 'gate-links', 'aria-label': 'More' }, h('a', { href: '/demo' }, 'Try the demo'), h('a', { href: REPO }, 'Code')));
}

async function signIn() {
  const { open, answer } = await usePasskey(await call('/owner/challenge'));
  const key = await open((await call('/owner/sign-in', answer)).wrapped);
  if (key) await call('/owner/unlock', { key: toUrl64(key), hours: hoursToOpen() });
  await enter();
}

function showSetup() {
  const code = setupCode ? null : field('Setup code', h('input', { name: 'code', autocomplete: 'off', required: true, spellcheck: 'false' }));
  const name = field('Your name', h('input', { name: 'name', autocomplete: 'name', required: true, maxlength: 60 }));
  gate(0,
    heading('Make this replica yours.', setupCode
      ? 'Your face, fingerprint or device PIN is all it takes. No account, no password.'
      : 'If you came from the setup command, run it once more: signing in on the way drops the code it carries. Then your passkey becomes the only way in.'),
    h('div', { class: 'gate-split' },
      h('form', { class: 'card gate-you', onsubmit: doing((event) => setUp(new FormData(event.target))) },
        face('face-big'),
        h('div', { class: 'stack' }, code, name, button('Create my passkey', { look: 'main go', mark: 'key-round', type: 'submit', wide: true })),
        h('p', { class: 'soft' }, 'Your device makes the passkey and keeps its secret half. Nothing to remember, nothing to type.')),
      aside('What your passkey does', ['Signs you in with one touch', 'Opens the memory, which stays encrypted', 'Nobody else can make one for this replica'])));
}

function download(recovery) {
  const link = h('a', { href: URL.createObjectURL(new Blob([`Playdeck replica recovery key\n\n${recovery}\n`], { type: 'text/plain' })), download: 'playdeck-recovery-key.txt' });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

// The key on screen, and a button that works only once the owner says it is kept.
export function keyToKeep(key, label, finish) {
  const recovery = toRecovery(key);
  const go = button(label, { look: 'main go', disabled: true, onclick: finish });
  return [
    h('ol', { class: 'recovery', 'aria-label': 'Recovery key' }, ...recovery.split(' ').map((group) => h('li', {}, group))),
    h('div', { class: 'pair' },
      button('Copy', { mark: 'copy', onclick: doing(async () => { await navigator.clipboard.writeText(recovery); toast('Copied'); }) }),
      button('Download', { mark: 'download', onclick: () => download(recovery) })),
    h('div', { class: 'key-done' }, h('label', { class: 'check' }, h('input', { type: 'checkbox', onchange: (event) => { go.disabled = !event.target.checked; } }), 'I have put it somewhere safe'), go),
  ];
}

async function setUp(form) {
  const code = setupCode ?? form.get('code');
  const name = form.get('name').trim();
  await call('/owner/check-code', { code });
  const { challenge } = await call('/owner/challenge');
  const key = newKey();
  const { made, wrapped } = await makePasskey({ challenge, name, key });
  gate(1,
    heading('Keep your recovery key.', wrapped
      ? 'If you lose every device, this key is the only other way in. Nobody can make it again, we keep no copy.'
      : 'This device signs you in but cannot hold the memory key, so you will paste this key to open the memory. Nobody can make it again, we keep no copy.'),
    h('div', { class: 'gate-split' },
      h('section', { class: 'card stack gate-key' }, ...keyToKeep(key, 'Continue', doing(async () => {
        await call('/owner/enroll', { code, name, challenge, made, wrapped, key: toUrl64(key) });
        await showHeadStart();
      }))),
      aside('Where to keep it', ['A password manager', 'Not in notes or chats', 'You can make a new one later, from Memory'])));
}

async function showHeadStart() {
  await load();
  gate(2,
    heading('Give it a head start.', 'Your own public pages, if you like. It reads them once and keeps only what you tick.'),
    h('div', { class: 'gate-split' },
      h('section', { class: 'card' }, profileForm()),
      h('div', { class: 'stack gate-aside-end' },
        aside('Only what you tick', ['Nothing is kept until you choose it', 'You can forget any fact later', 'Each fact keeps where it came from']),
        button('Go to my replica', { look: 'main go', wide: true, onclick: doing(() => enter()) }),
        h('p', { class: 'soft' }, 'You can do this later from Memory.'))));
}

// Opens the memory from inside: one touch, or the recovery key pasted.
export function unlockForm(open) {
  const hours = h('select', { 'aria-label': 'For how long', onchange: (event) => localStorage.setItem('hours', event.target.value) },
    ...[[1, '1 hour'], [8, '8 hours'], [24, 'a day'], [168, 'a week']].map(([value, label]) => h('option', { value: String(value), selected: value === hoursToOpen() }, label)));
  const paste = h('input', { type: 'password', autocomplete: 'off', placeholder: 'Recovery key', 'aria-label': 'Recovery key' });
  return h('div', { class: 'stack' },
    h('div', { class: 'row' }, button('Open for', { look: 'main', mark: 'lock-open', onclick: doing(async () => {
      const { key } = await usePasskey(await call('/owner/challenge'));
      if (!key) throw new Error('This passkey cannot open the memory. Use the recovery key.');
      await open(toUrl64(key), Number(hours.value));
    }) }), hours),
    h('details', {}, h('summary', {}, 'Use the recovery key'), h('form', { class: 'row', onsubmit: doing(async () => {
      const key = fromRecovery(paste.value);
      if (!key) throw new Error('That is not a whole recovery key');
      await open(toUrl64(key), Number(hours.value));
    }) }, paste, button('Open', { type: 'submit' }))));
}
