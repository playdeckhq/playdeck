import { callConnector } from './gateway.js';
import { ADDRESS, listed as mailListed } from './mail.js';
import { listed as driveListed } from './drive.js';
import { listed as notionListed } from './notion.js';
import { checkMinutes, checkSlots, checkStart } from './meet.js';
import { span } from './meetings.js';
import { AbilityError } from './trouble.js';
import { friendly } from './when.js';

const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/; // owner/name, as GitHub allows them
// The most a replica's /ask takes.
const QUESTION_CHARS = 2000;
// A replica's answer is a few thousand characters. Past this it is not an answer, and the model is not given it all.
const MAX_ANSWER_BYTES = 64 * 1024;
const ANSWER_CHARS = 4000;
const REPLICA_MS = 60_000;
// What a meeting is for, and who it is with: a line each on the owner's page.
const ABOUT_CHARS = 120;
const NAME_CHARS = 80;

function words(value, label, max = 4000) {
  if (typeof value !== 'string' || !value.trim()) throw new AbilityError(`${label} is empty`);
  if (value.length > max) throw new AbilityError(`${label} is longer than ${max} characters`);
  return value.trim();
}

function whole(value, label) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new AbilityError(`${label} must be a whole number above 0`);
  return number;
}

function address(value) {
  const clean = String(value ?? '').trim();
  if (!ADDRESS.test(clean)) throw new AbilityError('that is not one plain mail address');
  return clean;
}

function threadId(value) {
  if (!/^[0-9a-f]{8,32}$/.test(value ?? '')) throw new AbilityError('that is not a mail thread'); // Gmail's thread ids are hexadecimal
  return value;
}

// Repositories are the owner's list, so neither the model nor an issue's author can point the account elsewhere.
function listed(repo, repos) {
  if (!REPO.test(repo ?? '') || !repos.includes(repo)) throw new AbilityError(`${repo} is not on the owner's list`);
  return repo;
}

// An https address kept as its origin, so a path pasted with it is dropped. Anything else is null.
export function httpsOrigin(value) {
  const clean = typeof value === 'string' ? value.trim() : '';
  const url = URL.canParse(clean) ? new URL(clean) : null;
  return url?.protocol === 'https:' ? url.origin : null;
}

// Likewise for replicas: the model may name an example here or an address on the owner's list, and nothing else.
function replicaNamed(to, { examples, peers }) {
  const name = String(to ?? '').trim();
  if (examples?.has(name)) return name;
  const origin = httpsOrigin(name);
  if (!origin || !peers.includes(origin)) throw new AbilityError(`${name.slice(0, 100)} is not an example here or on the owner's list`);
  return origin;
}

async function askExample(slug, question, examples) {
  const example = examples?.get(slug);
  if (!example) throw new AbilityError(`there is no example ${slug} here any more`);
  return example.ask({ text: question });
}

// Server to server. The other replica checks Origin to keep out pages on other sites, and this is no page, so it names
// the replica's own address. The body is the question alone, and no cookie is kept for it.
async function askAddress(origin, question, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(`${origin}/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ text: question }), redirect: 'error', signal: AbortSignal.timeout(REPLICA_MS) });
  } catch (error) {
    throw new AbilityError(`the replica at ${origin} could not be reached: ${error.message}`, { cause: error });
  }
  if (!response.ok) {
    // Its reason is not passed on: those are someone else's words, and they would reach the model unmarked.
    await response.body?.cancel();
    throw new AbilityError(`the replica at ${origin} said no (${response.status})`);
  }
  return readAnswer(response, origin);
}

async function readAnswer(response, origin) {
  const parts = [];
  let size = 0;
  try {
    for await (const part of response.body ?? []) {
      size += part.length;
      if (size > MAX_ANSWER_BYTES) break;
      parts.push(part);
    }
  } catch (error) {
    throw new AbilityError(`the replica at ${origin} stopped answering: ${error.message}`, { cause: error });
  }
  if (size > MAX_ANSWER_BYTES) throw new AbilityError(`the replica at ${origin} sent more than an answer`);
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch (error) {
    // Not with the parser's message: it quotes what it could not read.
    throw new AbilityError(`the answer from ${origin} was not readable`, { cause: error });
  }
}

// What the other replica said last on the thread it opened for the question.
function replyOf(answer) {
  if (answer?.state === 'held') return 'It waits for its owner\'s yes before it answers.';
  const said = Array.isArray(answer?.messages) ? answer.messages.at(-1) : null;
  if (answer?.state !== 'done' || said?.from !== 'replica' || typeof said.text !== 'string') throw new AbilityError('no answer came back');
  return said.text.slice(0, ANSWER_CHARS);
}

export class GitHub {
  constructor({ connector, call = callConnector }) {
    Object.assign(this, { connector, call });
  }

  async #json(path, options) {
    const connector = await this.connector();
    if (!connector) throw new AbilityError('GitHub is not connected');
    const response = await this.call(connector, path, options);
    return response.json();
  }

  me() {
    return this.#json('/user');
  }

  issues(repo, since) {
    return this.#json(`/repos/${repo}/issues?state=open&sort=updated&direction=desc&per_page=20&since=${encodeURIComponent(since)}`);
  }

  comments(repo, issue) {
    return this.#json(`/repos/${repo}/issues/${issue}/comments?per_page=100`);
  }

  comment(repo, issue, body) {
    return this.#json(`/repos/${repo}/issues/${issue}/comments`, { method: 'POST', body: { body } });
  }

  open(repo, title, body) {
    return this.#json(`/repos/${repo}/issues`, { method: 'POST', body: { title, body } });
  }
}

const text = { type: 'string' };

// Everything the replica can do. `check` cleans what the model asked for before the gate sees it, `what` is the line
// the owner and the receipts read, and `words` names the part the owner may rewrite before saying yes.
export function makeAbilities({ github, config, notes, reminders, slack, mail, notion = null, drive = null, meetings = null, mine = null, examples = null, fetchImpl = fetch, now = () => new Date() }) {
  const signed = (body, auto) => (auto && config.get().signature ? `${body}\n\n${config.get().signature}` : body);
  return {
    'github.comment': {
      title: 'Reply on GitHub',
      about: 'Reply on an issue or pull request in one of the owner\'s repositories.',
      words: 'body',
      params: { type: 'object', properties: { repo: text, issue: { type: 'integer' }, body: text }, required: ['repo', 'issue', 'body'] },
      check: ({ repo, issue, body }) => ({ repo: listed(repo, config.get().repos), issue: whole(issue, 'issue'), body: words(body, 'the reply') }),
      what: ({ repo, issue }) => `reply on ${repo}#${issue}`,
      run: async ({ repo, issue, body }, { auto }) => (await github.comment(repo, issue, signed(body, auto))).html_url,
    },
    'github.open_issue': {
      title: 'Open a GitHub issue',
      about: 'Open an issue in one of the owner\'s repositories.',
      words: 'body',
      params: { type: 'object', properties: { repo: text, title: text, body: text }, required: ['repo', 'title', 'body'] },
      check: ({ repo, title, body }) => ({ repo: listed(repo, config.get().repos), title: words(title, 'the title', 200), body: words(body, 'the issue') }),
      what: ({ repo, title }) => `open "${title}" in ${repo}`,
      run: async ({ repo, title, body }, { auto }) => (await github.open(repo, title, signed(body, auto))).html_url,
    },
    'slack.post': {
      title: 'Post on Slack',
      about: 'Post a message to a Slack channel as the owner.',
      words: 'message',
      params: { type: 'object', properties: { channel: text, message: text }, required: ['channel', 'message'] },
      check: ({ channel, message }) => ({ channel: words(channel, 'the channel', 80), message: words(message, 'the message', 3000) }),
      what: ({ channel }) => `post to ${channel} on Slack`,
      run: ({ channel, message }) => slack.post(channel, message),
    },
    // For mail that came in. The address and the thread are the mail's own, never the model's, so this is not on its list.
    // Anyone can write a mail to steer it, so no rule lets a reply go out unread.
    'mail.reply': {
      title: 'Reply to a mail',
      about: 'Reply to a mail the owner got.',
      words: 'body',
      params: null,
      check: ({ thread, to, subject, body }) => ({ thread: threadId(thread), to: address(to), subject: typeof subject === 'string' ? subject : '', body: words(body, 'the reply') }),
      what: () => 'reply to a mail',
      neverAlone: 'a reply to a mail always needs your yes',
      run: ({ thread, to, body }, { auto }) => mail.reply({ thread, to, body: signed(body, auto) }),
    },
    'mail.write': {
      title: 'Write a mail',
      about: 'Send a new mail from the owner\'s Gmail to an address they named.',
      words: 'body',
      params: { type: 'object', properties: { to: text, subject: text, body: text }, required: ['to', 'subject', 'body'] },
      check: ({ to, subject, body }) => ({ to: address(to), subject: words(subject, 'the subject', 200), body: words(body, 'the mail') }),
      what: () => 'send a mail',
      run: ({ to, subject, body }, { auto }) => mail.send({ to, subject, body: signed(body, auto) }),
    },
    'mail.find': {
      title: 'Look in your mail',
      about: 'Search the owner\'s Gmail, with Gmail\'s own search words (from:, subject:, newer_than:2d).',
      words: 'query',
      params: { type: 'object', properties: { query: text }, required: ['query'] },
      check: ({ query }) => ({ query: words(query, 'the search', 200) }),
      what: () => 'look in the mail',
      run: async ({ query }) => mailListed(await mail.find(query)),
      // What it brings back was written by others.
      reads: true,
    },
    'notion.find': {
      title: 'Look in your Notion',
      about: 'Search the pages the owner shared from their Notion, by words in a title or in the text. It reads; it never writes there.',
      words: 'query',
      params: { type: 'object', properties: { query: text }, required: ['query'] },
      check: ({ query }) => ({ query: words(query, 'the search', 200) }),
      what: () => 'look in Notion',
      run: async ({ query }) => {
        if (!config.get().lookInNotion) throw new AbilityError('looking in Notion is switched off on the Connections page');
        return notionListed(await notion.find(query));
      },
      // A page may have been written by anyone it is shared with.
      reads: true,
    },
    'drive.find': {
      title: 'Look in your Drive',
      about: "Find files in the owner's Google Drive by words in the name or in the text. It gives each file's name and link; it opens, changes and shares nothing.",
      words: 'query',
      params: { type: 'object', properties: { query: text }, required: ['query'] },
      check: ({ query }) => ({ query: words(query, 'the search', 200) }),
      what: () => 'look in Drive',
      run: async ({ query }) => driveListed(await drive.find(query)),
      // A file shared with the owner was named by someone else.
      reads: true,
    },
    'note.leave': {
      title: 'Take a note for you',
      about: 'Leave a note for the owner to read later.',
      words: 'note',
      params: { type: 'object', properties: { note: text }, required: ['note'] },
      check: ({ note }) => ({ note: words(note, 'the note', 1000) }),
      what: () => 'leave a note for the owner',
      run: async ({ note }, { actor }) => {
        notes.append({ at: now().toISOString(), from: actor, note });
        return 'left for the owner';
      },
    },
    'reminder.set': {
      title: 'Set a reminder',
      about: 'Remind the owner of something at a time. `at` is an ISO 8601 time with its offset.',
      words: 'reminder',
      params: { type: 'object', properties: { at: text, reminder: text }, required: ['at', 'reminder'] },
      check: ({ at, reminder }) => {
        const when = new Date(at);
        if (Number.isNaN(when.getTime()) || when <= now()) throw new AbilityError('the time must be in the future');
        return { at: when.toISOString(), reminder: words(reminder, 'the reminder', 500) };
      },
      what: ({ at }) => `remind you ${friendly(at, config.get().timeZone)}`,
      run: async ({ at, reminder }) => {
        reminders.append({ at, reminder });
        return `set for ${at}`;
      },
    },
    // Only the question leaves: no facts, keys or cookies. What comes back is someone else's words.
    'replica.ask': {
      title: 'Ask another replica',
      // Read each time the model is shown its tools, so it is offered only the replicas there are.
      get about() {
        const known = [...(examples?.list() ?? []).map(({ slug, name, role }) => `${slug} (${name}, ${role}, an example)`), ...config.get().peers];
        return `Ask another replica one question and get its answer. Only the question is sent. \`to\` is one of: ${known.join('; ') || 'none yet'}.`;
      },
      words: 'question',
      params: { type: 'object', properties: { to: text, question: text }, required: ['to', 'question'] },
      check: ({ to, question }) => ({ to: replicaNamed(to, { examples, peers: config.get().peers }), question: words(question, 'the question', QUESTION_CHARS) }),
      what: ({ to }) => (to.startsWith('https://') ? `ask the replica at ${to}` : `ask the example replica ${to}`),
      run: async ({ to, question }) => replyOf(to.startsWith('https://') ? await askAddress(to, question, fetchImpl) : await askExample(to, question, examples)),
      reads: true,
    },
    // Only times leave: a few of the owner's free ones go out, and which of them suit comes back. The time both have
    // is not set here; it meets the gate as "meeting.set".
    'meeting.plan': {
      title: 'Find a meeting time',
      // Read each time the model is shown its tools, so it is offered only the replicas there are.
      get about() {
        const known = [...(examples?.list() ?? []).map(({ slug, name }) => `${slug} (${name}, an example)`), ...config.get().peers];
        return `Find a time for a call or a meeting with the owner of another replica. A few of the owner's free times are offered, the other replica says which suit, and the first both have is put before the owner. Never name a time yourself. \`with\` is one of: ${known.join('; ') || 'none yet'}. \`about\` says in a few words what the meeting is for. \`minutes\` is how long it takes, from 10 to 120.`;
      },
      words: 'about',
      params: { type: 'object', properties: { with: text, about: text, minutes: { type: 'integer' } }, required: ['with', 'about'] },
      check: ({ with: to, about, minutes = 30 }) => ({ with: replicaNamed(to, { examples, peers: config.get().peers }), about: words(about, 'what it is about', ABOUT_CHARS), minutes: checkMinutes(minutes) }),
      what: ({ with: to }) => `find a time with ${meetings.nameOf(to)}`,
      run: (params, { actor }) => meetings.plan(params, { actor }),
    },
    // A time two replicas agreed, or one another replica asks for. The model never names a time, so this is not on its
    // list. `with` is the replica to tell once it is set, or null when that replica is the one that asked.
    'meeting.set': {
      title: 'Set a meeting',
      about: 'Set a meeting at a time two replicas agreed.',
      words: 'about',
      params: null,
      check: ({ with: to = null, name, about, start, minutes, offered = [], yes = [] }) => ({
        with: to === null ? null : replicaNamed(to, { examples, peers: config.get().peers }),
        name: words(name, 'the name', NAME_CHARS),
        about: words(about, 'what it is about', ABOUT_CHARS),
        start: checkStart(start),
        minutes: checkMinutes(minutes),
        offered: checkSlots(offered),
        yes: checkSlots(yes),
      }),
      // Receipts keep this line for good, so it names no one; the owner reads who and when on their page.
      what: () => 'set a meeting',
      shown: ({ name, start, minutes }) => `Meeting with ${name}, ${span(start, minutes, config.get().timeZone)}`,
      run: (params) => meetings.set(params),
    },
    // Asked by another replica through the open door. It hears which of its times suit, and never why the others do not.
    'meeting.answer': {
      title: 'Say which times suit',
      about: 'Tell another replica which of the times it offered suit the owner.',
      words: 'about',
      params: null,
      check: ({ from, about, minutes, slots }) => ({ from: words(from, 'who asks', NAME_CHARS), about: words(about, 'what it is about', ABOUT_CHARS), minutes: checkMinutes(minutes), slots: checkSlots(slots) }),
      what: () => 'say which offered times suit',
      run: (params) => meetings.answer(params),
    },
    'memory.keep': {
      title: 'Keep what an agent learned',
      about: 'Keep a fact one of the owner\'s own agents proposed.',
      words: 'object',
      params: null, // proposed through the MCP door, never by the replica's own model
      check: ({ subject, relation, object }) => ({ subject: words(subject, 'who', 160), relation: words(relation, 'what', 160), object: words(object, 'the rest', 160) }),
      // Receipts and Slack carry this line for good, so it holds none of the fact; the owner reads the fact itself.
      what: () => 'keep a fact an agent learned about you',
      shown: ({ subject, relation, object }) => (subject === 'owner' ? `Keep "${relation} ${object}" about you` : `Keep "${subject} ${relation} ${object}"`),
      neverAlone: 'what an agent learned always needs your yes',
      run: async (fact, { actor }) => {
        // Kept as the owner's yes, which it is. The memory is sealed, so this works only while the owner has it open.
        mine.learn({ ...fact, source: 'approval', from: actor });
        return 'kept';
      },
    },
    answer: {
      title: 'Answer people who write',
      about: 'Answer someone who wrote to the replica.',
      words: 'reply',
      params: null, // the replica asks for this itself; it is not on the model's list
      check: ({ thread, reply }) => ({ thread: words(thread, 'the thread', 80), reply: words(reply, 'the reply') }),
      what: () => 'answer a message',
      run: async ({ reply }) => reply,
    },
  };
}

// The list a model is shown, as functions. Dots are not allowed in their names.
export function toolsFor(abilities, names) {
  return names.filter((name) => abilities[name].params).map((name) => ({
    type: 'function',
    function: { name: name.replace('.', '_'), description: abilities[name].about, parameters: abilities[name].params },
  }));
}

export function abilityNamed(abilities, toolName) {
  return Object.keys(abilities).find((name) => name.replace('.', '_') === toolName && abilities[name].params) ?? null;
}
