import { call, h, lasting, plural, toast } from './ui.js';

// What the server last said, shared by every page. Pages read it; only load and act change it.
export const store = { state: null, changed: () => {}, go: () => {} };

let seen = '';
// The hours left and the machine's age change by themselves and are not news.
const gist = (state) => JSON.stringify({ ...state, awake: { ...state.awake, up: 0 }, watch: { ...state.watch, last: 0 }, mail: { ...state.mail, last: 0 } });

// True when something the pages show is different from before.
export async function load() {
  store.state = await call('/owner/state');
  const now = gist(store.state);
  const isNew = now !== seen;
  seen = now;
  return isNew;
}

export async function act(path, body, done) {
  const answer = await call(path, body);
  await load();
  store.changed();
  if (done) toast(done);
  return answer;
}

export const set = (changes, done = 'Saved') => act('/owner/settings', changes, done);

export const hasApp = (provider, name) => (store.state.connectors ?? []).some((c) => c.provider === provider && (!name || c.name === name));
// Slack connects as the owner ("slack") or as a bot ("slack_bot"); either one will do.
export const hasSlack = () => hasApp('slack') || hasApp('slack_bot');

// What the replica can reach. A model or a reader is how it works, not a place it works in, so those come last.
export function apps() {
  const { settings } = store.state;
  return [
    { id: 'github', name: 'GitHub', on: hasApp('github'), does: 'Drafts replies to issues in the repositories you list' },
    { id: 'gmail', name: 'Gmail', on: hasApp('composio') && Boolean(settings.mailAccount), does: 'Drafts replies to people who write to you' },
    { id: 'calendar', name: 'Google Calendar', on: hasApp('composio') && Boolean(settings.calendarAccount), does: 'Finds times with other replicas, adds what you approve' },
    { id: 'telegram', name: 'Telegram', on: settings.telegramPaired, does: 'Asks for your yes where you are' },
    { id: 'slack', name: 'Slack', on: hasSlack(), does: 'Tells you in a channel when something waits' },
    { id: 'drive', name: 'Google Drive', on: hasApp('composio') && Boolean(settings.driveAccount), does: 'Finds your files by name or by the words in them' },
    { id: 'notion', name: 'Notion', on: hasApp('notion') && Boolean(settings.lookInNotion), does: 'Looks in the pages you shared, when you ask' },
    { id: 'linkedin', name: 'LinkedIn', on: hasApp('apify'), does: 'Reads your own profile when you ask' },
    { id: 'x', name: 'X', on: hasApp('apify'), does: 'Reads your own posts when you ask, to write like you' },
  ];
}

/* ---------- words for what the server says ---------- */

const FAMILIES = { '*': 'Anything', 'github.*': 'Anything on GitHub' };
export const families = Object.entries(FAMILIES);

export const actionName = (action) => FAMILIES[action] ?? store.state.abilities.find((a) => a.name === action)?.title ?? action;

// Who it was, without the github: or agent: in front.
export const person = (actor) => (actor === 'owner' ? 'You' : actor === 'visitor' ? 'A visitor' : actor === 'mail' ? 'Someone by mail' : actor === 'reminder' ? 'Your reminder' : actor.replace(/^(github|agent):/, ''));
export const place = (actor) => (actor.startsWith('github:') ? 'on GitHub' : actor.startsWith('agent:') ? 'while working for you' : actor === 'mail' ? 'in your inbox' : actor === 'reminder' ? '' : 'on your public page');
export const by = (actor) => (actor === 'owner' ? 'You, in your talk' : `${person(actor)} ${place(actor)}`.trim());

// Why the gate asked, in the owner's words: "rule for meeting.set by visitor" is "of your rule for Set a meeting".
export function whyWords(why = '') {
  // The gate's own line for a rule: the ability's name, then perhaps who it is for.
  const [, action, actor] = /^rule for (\S+)(?: by (.+))?$/.exec(why) ?? [];
  return action ? `of your rule for "${actionName(action)}"${actor ? ` for ${person(actor)}` : ''}` : why;
}

export function appOf({ actor = '', action = '' } = {}) {
  if (action.startsWith('github') || actor.startsWith('github:')) return 'github';
  if (action.startsWith('mail') || actor === 'mail') return 'gmail';
  if (action.startsWith('slack')) return 'slack';
  if (action.startsWith('meeting')) return 'calendar';
  if (action.startsWith('notion')) return 'notion';
  if (action.startsWith('drive')) return 'drive';
  return null;
}

// "never takes calls before" said to the owner: "never take calls before".
export function toYou(relation) {
  const words = relation.replace(/\bthemselves\b/, 'yourself').split(' ');
  const first = /^(never|always|often|usually|rarely|also)$/.test(words[0]) ? 1 : 0;
  const verb = words[first] ?? '';
  const plain = { is: 'are', was: 'were', has: 'have', does: 'do', goes: 'go' };
  // A verb said of one other person: watches, tries, works. "focus" and "miss" end in s already.
  if (Object.hasOwn(plain, verb.replace(/,$/, ''))) words[first] = plain[verb.replace(/,$/, '')] + (verb.endsWith(',') ? ',' : '');
  else if (/(ch|sh|ss|x)es$/.test(verb)) words[first] = verb.slice(0, -2);
  else if (/[^aeiou]ies$/.test(verb)) words[first] = `${verb.slice(0, -3)}y`;
  else if (/[^su]s$/.test(verb)) words[first] = verb.slice(0, -1);
  return words.join(' ');
}

// The gate's own record of a choice: "approved github.comment for".
export const choiceOf = (relation) => /^(approved|declined) (\S+) for$/.exec(relation)?.slice(1) ?? null;

export function sentence({ subject, relation, object }) {
  const isYou = subject.toLowerCase() === 'owner';
  const strong = (text) => h('b', {}, text);
  if (isYou && relation === 'when writing') return ['When you write: ', strong(object)];
  const [choice, action] = choiceOf(relation) ?? [];
  if (choice) return [`You ${choice} "${actionName(action)}" for `, strong(person(object))];
  return [strong(isYou ? 'You' : subject), ` ${isYou ? toYou(relation) : relation} `, strong(object)];
}

/* ---------- receipts in words ---------- */

const KINDS = {
  done: 'Done', held: 'Asked you', refused: 'Turned away', declined: 'You said no', failed: 'Did not work', rules: 'Rules changed', unlocked: 'Memory opened', 'owner signed in': 'You signed in',
  'owner enrolled': 'You became the owner', 'forgot a fact': 'Forgot a fact', 'opened a fact': 'Opened a fact to anyone', 'closed a fact': 'Closed a fact', 'read a profile': 'Read a profile',
  'kept from a profile': 'Kept from a profile', 'not learned': 'Not learned', 'not told': 'Could not reach you', 'changed the key': 'New recovery key',
  saved: 'Saved its computer', 'not saved': 'Could not save', 'agent connected': 'Connected an agent', 'agent disconnected': 'Disconnected an agent', 'agent asked': 'An agent asked', uninvited: 'Took back an invite',
  'woke for': 'Woken by GitHub', 'hook secret made': 'New secret for GitHub', 'hook off': 'GitHub may not wake it',
};
const YOURS = new Set(['declined', 'rules', 'unlocked', 'owner signed in', 'owner enrolled', 'forgot a fact', 'opened a fact', 'closed a fact', 'read a profile', 'kept from a profile', 'changed the key', 'agent connected', 'agent disconnected', 'uninvited', 'hook secret made', 'hook off']);
const TONES = { done: 'green', held: 'amber', refused: 'red', declined: 'red', failed: 'red', 'not told': 'red', 'not learned': 'amber', 'not saved': 'amber' };

const upper = (text) => text.charAt(0).toUpperCase() + text.slice(1);

// A call from GitHub, and how long it had slept before it: "Woke for acme/site#41", "after 3 h 12 min asleep".
export function wakeWords({ repo, event, number, asleepFor }) {
  return {
    what: event === 'ping' ? `GitHub said hello from ${repo}` : `Woke for ${repo}#${number}`,
    slept: asleepFor > 0 ? `after ${lasting(Math.round(asleepFor / 60))} asleep` : 'already awake',
  };
}

export function receiptWords(receipt) {
  const { kind, detail = {} } = receipt;
  const byYou = YOURS.has(kind) || /by the owner$/.test(detail.why ?? '');
  const isRefused = kind === 'refused';
  const said = {
    'read a profile': `Read ${detail.what}, found ${detail.found}`,
    'kept from a profile': `Kept ${plural(detail.kept, 'fact')} from ${detail.what}`,
    declined: `You said no to "${actionName(detail.action ?? '')}" for ${person(detail.actor ?? 'visitor')}`,
    rules: `Rules changed, ${plural((detail.rules ?? []).length, 'rule')} now`,
    saved: `Save point ${detail.id}: ${detail.comment}`,
    'not saved': `No save point this time: ${detail.why}`,
    'agent connected': `Connected ${detail.name}`,
    'agent disconnected': `Disconnected ${detail.name}`,
    'agent asked': `${detail.name} asked about you`,
    'woke for': `${wakeWords(detail).what}, ${wakeWords(detail).slept}`,
  }[kind];
  return {
    text: said ?? (detail.what ? upper(detail.what) : KINDS[kind] ?? kind),
    chip: kind === 'done' ? (byYou ? 'You approved' : detail.actor === 'owner' ? 'You asked' : 'By your rule') : TONES[kind] ? KINDS[kind] : byYou ? 'You' : 'Itself',
    tone: TONES[kind] ?? '',
    group: isRefused ? 'away' : byYou ? 'you' : 'rules',
    app: kind === 'woke for' ? 'github' : appOf(detail),
    mark: { 'woke for': 'alarm-clock', 'hook secret made': 'key-round', 'hook off': 'moon', unlocked: 'lock-open', rules: 'shield-check', 'owner enrolled': 'user', 'owner signed in': 'key-round', 'changed the key': 'key-round', 'read a profile': 'scan-search', 'kept from a profile': 'brain', 'forgot a fact': 'trash', 'opened a fact': 'globe', 'closed a fact': 'lock', declined: 'x', refused: 'shield-check', held: 'inbox', failed: 'x', saved: 'save', 'not saved': 'save', 'agent connected': 'bot', 'agent disconnected': 'bot', 'agent asked': 'bot' }[kind] ?? 'check',
  };
}
