import { act, actionName, families, person, store } from './store.js';
import { button, choices, doing, field, h, icon, logo } from './ui.js';

const EFFECTS = [['allow', 'Do it'], ['ask', 'Ask me'], ['deny', 'Never']];
// The page's two columns of groups. The two lookups sit on the right so that the columns end near each other.
const LEFT = [
  ['GitHub', 'github', (name) => name.startsWith('github.')],
  ['Mail', 'gmail', (name) => name.startsWith('mail.')],
  ['Calendar', 'calendar', (name) => name.startsWith('meeting.')],
  ['Slack', 'slack', (name) => name.startsWith('slack.')],
];
const RIGHT = [
  ['People who write to you', null, (name) => name === 'answer' || name === 'note.leave'],
  ['For you', null, (name) => name === 'reminder.set'],
  ['Notion', 'notion', (name) => name.startsWith('notion.')],
  ['Drive', 'drive', (name) => name.startsWith('drive.')],
];
const NOTES = {
  'github.comment': 'On issues and pull requests in your list', 'github.open_issue': 'In a repository on your list', 'mail.reply': 'To the sender, in the same thread', 'mail.write': 'To an address you named', 'mail.find': 'When you ask it to',
  'meeting.plan': 'With another replica, from your free times', 'meeting.set': 'At a time both replicas agreed', 'meeting.answer': 'To a replica that asks for a time with you',
  'slack.post': 'As you, in a channel you named', 'notion.find': 'In pages you shared, when you ask', 'drive.find': 'By name or words, when you ask', answer: 'On your public page, with open facts only', 'note.leave': 'When it cannot answer', 'reminder.set': 'When you ask it to',
};

const TALLY = [['allow', 'It does alone'], ['ask', 'It asks you first'], ['deny', 'It never does']];

const save = (rules) => act('/owner/rules', { rules }, 'Rules saved');
// The rule for anyone that this ability falls under, as the server picks it: the longest name that fits.
const fits = (pattern, name) => pattern === '*' || pattern === name || (pattern.endsWith('.*') && name.startsWith(pattern.slice(0, -1)));
const ruleFor = (name) => store.state.rules.filter((r) => !r.actor && fits(r.action, name)).sort((a, b) => b.action.length - a.action.length)[0];
const effectOf = ({ name, always }) => (always ? 'ask' : ruleFor(name)?.effect ?? 'ask');

// How many things it may do alone, ask about, or never do, for anyone: the page in three numbers.
const tally = (abilities) => TALLY.map(([effect, label]) => h('div', { class: 'rules-count' }, h('small', {}, label), h('b', {}, String(abilities.filter((a) => effectOf(a) === effect).length))));

function abilityRow({ name, title, always }) {
  const rule = ruleFor(name);
  const effect = rule?.effect ?? 'ask';
  const isOwn = rule?.action === name;
  const limit = h('input', { class: 'limit', type: 'number', min: 1, placeholder: 'no limit', 'aria-label': `Times a day, ${title}` });
  limit.value = rule?.perDay ?? '';
  const put = (changes) => save([...store.state.rules.filter((r) => !(r.action === name && !r.actor)), { action: name, effect, ...(rule?.perDay && { perDay: rule.perDay }), ...changes }]);
  limit.addEventListener('change', doing(() => put({ perDay: Number(limit.value) || undefined })));
  return h('li', {},
    h('div', {}, h('b', {}, title), h('small', {}, rule && !isOwn ? `${NOTES[name] ?? ''}. Under "${actionName(rule.action)}"` : NOTES[name] ?? '')),
    always ? h('span', { class: 'chip chip-amber' }, icon('lock', 12), 'Always asks you') : effect === 'allow' ? h('label', { class: 'a-day' }, limit, 'a day') : null,
    always ? null : choices(`What it may do: ${title}`, EFFECTS, effect, (id) => put({ effect: id }), 'seg-effects'));
}

export function drawRules() {
  const { rules, abilities, people, receipts } = store.state;
  const special = rules.map((rule, index) => ({ rule, index })).filter(({ rule }) => rule.actor || families.some(([id]) => id === rule.action));
  const action = h('select', { name: 'action' }, ...families.map(([id, label]) => h('option', { value: id }, label)), ...abilities.filter((a) => !a.always).map((a) => h('option', { value: a.name }, a.title)));
  const actor = h('input', { name: 'actor', placeholder: 'Anyone', maxlength: 80, list: 'people' });
  const names = [...new Set([...people.map((p) => p.name), 'visitor', 'owner', ...receipts.last.map((r) => r.detail?.actor).filter(Boolean)])];
  const effect = h('select', { name: 'effect' }, ...EFFECTS.map(([id, label]) => h('option', { value: id }, label)));
  const perDay = h('input', { name: 'perDay', type: 'number', min: 1, placeholder: 'No limit' });
  const group = ([label, app, isIn]) => {
    const list = abilities.filter((a) => isIn(a.name));
    return list.length ? h('section', {}, h('h2', { class: 'sub' }, app ? logo(app, 16) : icon(label === 'For you' ? 'user' : 'users', 16), label), h('ul', { class: 'list rules' }, ...list.map(abilityRow))) : null;
  };
  return h('div', { class: 'wide-column' },
    h('section', { class: 'rules-note' },
      h('div', { class: 'rules-say' }, h('span', { class: 'app-face' }, icon('shield-check', 18)),
        h('p', {}, h('b', {}, 'The model cannot change a rule.'), ' Every act is checked here before it happens. A rule for one person beats a rule for anyone, and where no rule fits, it asks you.')),
      ...tally(abilities)),
    h('div', { class: 'rules-grid' },
      h('div', { class: 'rules-col' }, ...LEFT.map(group)),
      h('div', { class: 'rules-col' }, ...RIGHT.map(group),
        h('section', {}, h('h2', { class: 'sub' }, icon('layers', 16), 'For one person, or for a whole app'),
          special.length ? h('ul', { class: 'list rules' }, ...special.map(({ rule, index }) => h('li', {},
            h('div', {}, h('b', {}, actionName(rule.action)), h('small', {}, `${rule.actor ? `when it is for ${person(rule.actor)}` : 'for anyone'}${rule.perDay ? `, up to ${rule.perDay} a day, then it asks` : ''}`)),
            choices('What it may do', EFFECTS, rule.effect, (id) => save(rules.map((r, i) => (i === index ? { ...r, effect: id } : r))), 'seg-effects'),
            h('button', { class: 'bare', type: 'button', title: 'Remove this rule', 'aria-label': 'Remove this rule', onclick: doing(() => save(rules.filter((_, i) => i !== index))) }, icon('trash', 15))))) : null,
          h('form', { class: 'card new-rule', onsubmit: doing(() => save([...rules, { action: action.value, effect: effect.value, ...(actor.value.trim() && { actor: actor.value.trim() }), ...(perDay.value && { perDay: Number(perDay.value) }) }])) },
            field('What', action), field('For whom', actor, h('datalist', { id: 'people' }, ...names.map((n) => h('option', { value: n })))), field('It may', effect), field('A day', perDay), button('Add rule', { look: 'main', mark: 'plus', type: 'submit' }))))));
}
