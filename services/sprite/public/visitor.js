import { $, call, h, icon, thinking } from './ui.js';

const POLL_MS = 6000;
// An invite link carries its key after the #, which browsers do not send along with the request for the page.
const key = new URLSearchParams(location.hash.slice(1)).get('k');
// An example replica's page is /e/<slug>, and it asks that example's own routes under it.
const base = /^\/e\/[a-z0-9-]{1,40}$/.test(location.pathname) ? location.pathname : '';
let thread = null;

const bubble = ({ from, text }) => h('p', { class: from === 'them' ? 'bubble' : 'answer' }, text);

function show(messages, note = '') {
  // The note is a line of words, or what stands for an answer on its way.
  $('talk').replaceChildren(...messages.map(bubble), ...(note ? [typeof note === 'string' ? h('p', { class: 'note' }, note) : note] : []));
  $('talk').scrollTop = $('talk').scrollHeight;
}

let messages = [];
let waiting = false;

async function poll() {
  if (!waiting || !thread) return;
  const latest = (await call(`${base}/thread?id=${encodeURIComponent(thread)}`)).messages;
  if (latest.length === messages.length) return;
  messages = latest;
  waiting = messages.at(-1)?.from === 'them';
  show(messages);
}

async function start() {
  const me = await call(`${base}/me`);
  const name = me.name ?? 'A replica';
  document.title = me.name ? `${name}'s replica${me.example ? ' (example)' : ''}` : 'A replica on Playdeck';
  $('name').textContent = me.name ? `${name}'s replica` : 'A replica, not set up yet';
  $('example').hidden = !me.example;
  if (me.example) {
    $('face').src = `/people/${base.slice('/e/'.length)}.svg`;
    $('face').classList.add('door-face');
  }
  $('state').textContent = me.enrolled ? (me.door ? (me.awake ? 'Awake and answering' : 'Answers when you write') : 'Not taking messages at the moment') : 'Its owner has not arrived';
  $('state').classList.toggle('on', me.door);
  $('about').hidden = !me.about;
  $('about').textContent = me.about;
  $('ask').hidden = !me.door;
  $('foot').hidden = !me.door;
  if (me.door) {
    const starters = [
      ['blue', `What does ${name} work on?`, 'Answered from what is open', `What does ${name} work on?`],
      ['amber', 'Leave a note', me.example ? 'Kept with this example' : `${name} reads it later`, 'I would like to leave a note: '],
    ];
    const row = h('div', { class: 'starters' }, ...starters.map(([tone, head, hint, text]) => h('button', { class: `try try-${tone}`, type: 'button', onclick: () => { $('text').value = text; $('text').focus(); } }, h('b', {}, head), h('small', {}, hint))));
    $('talk').replaceChildren(row);
  }
  $('foot').textContent = me.example
    ? `This is an example. ${name} is made up, to show how a replica answers: from the facts written for it, with notes for the rest and a receipt of what it does.`
    : `This is software that stands in for ${name}. It answers from what ${name} chose to make open, leaves notes for the rest, and keeps a receipt of what it does.`;
}

$('text').addEventListener('input', () => {
  $('text').style.height = 'auto';
  $('text').style.height = `${Math.min($('text').scrollHeight, 160)}px`;
});
$('text').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    $('ask').requestSubmit();
  }
});
$('ask').addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = $('text').value.trim();
  if (!text) return;
  const button = $('ask').querySelector('button');
  button.disabled = true;
  show([...messages, { from: 'them', text }], thinking('Thinking'));
  try {
    const done = await call(`${base}/ask`, { text, thread, key });
    ({ thread, messages } = done);
    waiting = done.state === 'held';
    show(messages, waiting ? 'This one needs its owner\'s yes. The answer will show here.' : '');
    $('text').value = '';
    $('text').style.height = 'auto';
  } catch (error) {
    show(messages, `Not sent: ${error.message}`);
  }
  button.disabled = false;
  $('text').focus();
});

$('ask').querySelector('button').append(icon('arrow-up', 17));
setInterval(() => poll().catch((error) => console.warn(error.message)), POLL_MS);
start().catch((error) => { $('state').textContent = error.message; });
