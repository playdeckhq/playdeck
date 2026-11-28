import { by, receiptWords, store } from './store.js';
import { blank, choices, clock, dayOf, h, icon, logo } from './ui.js';

let filter = 'all';
let search = '';
let chosen = null;

const brief = (hash) => `${hash.slice(0, 4)}…${hash.slice(-4)}`;

// This receipt with its neighbours, three in all, each holding the fingerprint of the one below it.
function chain(r) {
  const { last } = store.state.receipts;
  const near = [r.n + 1, r.n, r.n - 1, r.n - 2].map((n) => last.find((x) => x.n === n)).filter(Boolean).slice(0, 3);
  return h('ol', { class: 'chain', 'aria-label': 'Its place in the chain' }, ...near.flatMap((x, i) => [
    i ? h('li', { class: 'chain-link' }, icon('link', 13), `holds ${brief(x.hash)}`) : null,
    h('li', { class: `chain-block ${x === r ? 'chain-this' : ''}` }, h('span', { class: 'chain-n' }, String(x.n)), h('span', { class: 'chain-text' }, receiptWords(x).text), h('code', {}, brief(x.hash))),
  ]));
}

function detail(r) {
  const words = receiptWords(r);
  const rows = [
    [words.tone ? 'Outcome' : 'Who', words.chip],
    ['Why', r.detail?.why],
    ['For', r.detail?.actor ? by(r.detail.actor) : null],
    ['When', new Date(r.at).toLocaleString([], { dateStyle: 'long', timeStyle: 'medium' })],
    ['Words', r.detail?.words ? `${brief(r.detail.words)}, a fingerprint` : null],
  ].filter(([, value]) => value);
  return h('aside', { class: `receipt receipt-${words.tone || 'you'}` },
    h('header', { class: 'receipt-head' }, h('span', { class: 'receipt-mark' }, words.app ? logo(words.app, 20) : icon(words.mark, 20)), h('div', {}, h('small', {}, `Receipt ${r.n}`), h('h2', {}, words.text))),
    h('dl', {}, ...rows.flatMap(([label, value]) => [h('dt', {}, label), h('dd', {}, value)])),
    h('section', { class: 'chain-box' }, chain(r), h('p', { class: 'receipt-foot' }, 'Each receipt carries the fingerprint of the one before it. Change one and every later one stops fitting.')));
}

export function drawReceipts() {
  const { last, count, broken } = store.state.receipts;
  const all = last.map((r) => ({ r, words: receiptWords(r) }));
  const groups = { all: () => true, you: ({ words }) => words.group === 'you', rules: ({ words }) => words.group === 'rules', away: ({ words }) => words.group === 'away' };
  const box = h('input', { type: 'search', placeholder: 'Search receipts', 'aria-label': 'Search receipts', autocomplete: 'off' });
  box.value = search;
  const list = h('div', { class: 'receipts', 'data-keep': 'receipts' });
  const side = h('div', { class: 'receipt-side' });
  const fill = () => {
    const shown = all.filter(groups[filter]).filter(({ r, words }) => `${words.text} ${words.chip} ${r.detail?.actor ?? ''}`.toLowerCase().includes(search.toLowerCase()));
    const now = shown.find(({ r }) => r.n === chosen) ?? shown[0];
    const days = [...new Set(shown.map(({ r }) => dayOf(r.at)))];
    list.replaceChildren(...(shown.length ? days.flatMap((day) => [h('h2', { class: 'day' }, day), ...shown.filter(({ r }) => dayOf(r.at) === day).map(({ r, words }) => h('button', { type: 'button', class: 'line', 'aria-current': r === now.r ? 'true' : false, onclick: () => { chosen = r.n; fill(); } },
      h('time', {}, clock(r.at)), h('span', { class: 'app-face' }, words.app ? logo(words.app, 17) : icon(words.mark, 16)), h('span', { class: 'line-text' }, words.text), h('span', { class: `chip ${words.tone ? `chip-${words.tone}` : ''}` }, words.chip), h('code', {}, brief(r.hash))))]) : [blank('receipt-text', 'No receipts here', 'Nothing fits this search.')]));
    side.replaceChildren(...(now ? [detail(now.r)] : []));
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
  const amount = (id) => all.filter(groups[id]).length;
  return h('div', { class: 'ledger' },
    h('div', { class: 'ledger-top' }, h('label', { class: 'search' }, icon('search', 15), box),
      h('span', { class: `chip ${broken ? 'chip-red' : 'chip-green'}` }, icon(broken ? 'x' : 'link', 13), broken ? `Receipt ${broken} does not fit` : `${count} receipts, chain whole`),
      choices('Which receipts', [['all', 'All', amount('all')], ['you', 'You decided', amount('you')], ['rules', 'Your rules', amount('rules')], ['away', 'Turned away', amount('away')]], filter, pick, 'seg-plain')),
    list, side);
}
