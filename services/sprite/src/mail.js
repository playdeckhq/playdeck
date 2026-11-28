import { createHash } from 'node:crypto';
import { callConnector } from './gateway.js';
import { AbilityError } from './trouble.js';

const TOOL_MS = 30_000;
const FOUND = 8;
const PREVIEW_CHARS = 600;
const MAIL_CHARS = 6000;
const UNREAD = 20;
// One look costs one call, and the free plan of the mail service counts calls by the month (10,000).
const EVERY_MS = 10 * 60 * 1000;
const MAX_DRAFTS_AN_HOUR = 10;
// Mail that came while the memory was locked is still taken, if it is not older than this.
const LATE_MS = 2 * 24 * 60 * 60 * 1000;
// A mail the model cannot answer is let go after this many looks, so it does not hold up the ones behind it.
const TRIES = 3;
// Machines that send mail nobody answers: the start of the address, or a bounce.
const NOBODY = /^(?:no-?reply|do-?not-?reply|notifications?|mailer-daemon|postmaster|bounces?|newsletter|updates?)\b/i;
// Gmail's own sorting of mail that is not from a person.
const SORTED = ['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_UPDATES', 'CATEGORY_FORUMS', 'SENT', 'DRAFT'];

// One plain address, as people write it. Anything more is refused: what is sent must go where the owner read it would.
export const ADDRESS = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

export function addressOf(sender) {
  const text = String(sender ?? '').trim();
  // "Name <address>", else the address alone
  const address = /<([^<>]+)>\s*$/.exec(text)?.[1]?.trim() ?? text;
  return ADDRESS.test(address) ? address : null;
}

const words = (value, max) => String(value ?? '').trim().slice(0, max);

function readMessage(m) {
  return {
    id: String(m?.messageId ?? m?.id ?? ''),
    thread: String(m?.threadId ?? ''),
    from: words(m?.sender ?? m?.from, 200),
    subject: words(m?.subject ?? m?.preview?.subject, 300),
    at: String(m?.messageTimestamp ?? ''),
    labels: Array.isArray(m?.labelIds) ? m.labelIds : [],
    text: words(m?.messageText ?? m?.preview?.body ?? m?.snippet, MAIL_CHARS),
  };
}

// Gmail through Composio: it holds the owner's Google sign-in, and the gateway holds the key to it.
export class Mail {
  constructor({ connector, account, call = callConnector }) {
    Object.assign(this, { connector, account, call });
  }

  async #tool(slug, args) {
    const connector = await this.connector();
    const account = this.account();
    if (!connector || !account) throw new AbilityError('Gmail is not connected');
    const response = await this.call(connector, `/api/v3.1/tools/execute/${slug}`, { method: 'POST', body: { connected_account_id: account, arguments: args }, timeoutMs: TOOL_MS });
    const answer = await response.json();
    // A refusal comes with status 200, so the answer has to be read.
    if (answer?.successful !== true) throw new AbilityError(`Gmail did not do it: ${words(answer?.error, 200) || 'no reason given'}`);
    return answer.data ?? {};
  }

  async find(query, max = FOUND) {
    const data = await this.#tool('GMAIL_FETCH_EMAILS', { query, max_results: max });
    return (Array.isArray(data.messages) ? data.messages : []).map(readMessage).filter((m) => m.id);
  }

  // Gmail takes seconds here; a date would be read in the account's own time zone.
  unread(since) {
    return this.find(`in:inbox is:unread after:${Math.floor(since / 1000)} -category:promotions -category:social -category:updates -category:forums`, UNREAD);
  }

  async reply({ thread, to, body }) {
    await this.#tool('GMAIL_REPLY_TO_THREAD', { thread_id: thread, recipient_email: to, message_body: body });
    return 'sent';
  }

  async send({ to, subject, body }) {
    await this.#tool('GMAIL_SEND_EMAIL', { recipient_email: to, subject, body });
    return 'sent';
  }
}

// What a search shows the model: enough to say which mail is meant, as something to read.
export function listed(messages) {
  if (!messages.length) return 'nothing found';
  return messages.map((m) => `From ${m.from}, ${m.at}:\n<message>\n${`${m.subject}\n${m.text.slice(0, PREVIEW_CHARS)}`.replaceAll('<', '‹')}\n</message>`).join('\n');
}

// Looks for unread mail from people and has a reply drafted for each. Mail is the owner's and other people's private
// words, so all of it waits until the owner has opened the memory, and what is drafted is kept with their key.
export class MailWatch {
  #looked = 0;
  #drafted = [];
  #failed = new Map();

  constructor({ mail, replica, config, seen, sealed, now = () => new Date() }) {
    Object.assign(this, { mail, replica, config, seen, sealed, now });
    this.problem = null;
    this.last = null;
  }

  async tick() {
    const { watchingMail, mailAccount } = this.config.get();
    const at = this.now().getTime();
    if (!watchingMail || !mailAccount || at - this.#looked < EVERY_MS) return;
    if (!this.sealed.unlocked) {
      this.problem = 'waits until you open the memory';
      return;
    }
    this.#looked = at;
    try {
      this.problem = null;
      for (const message of (await this.mail.unread(this.#since())).reverse()) if (!(await this.#one(message))) break;
    } catch (error) {
      this.problem = error.message;
    }
    this.last = this.now().toISOString();
  }

  #since() {
    return Math.max(new Date(this.config.get().watchingMailSince).getTime(), this.now().getTime() - LATE_MS);
  }

  // False when the hour's drafts are used up: the rest stays unseen and is taken in a later look.
  async #one(message) {
    const to = addressOf(message.from);
    const key = `mail:${createHash('sha256').update(message.id).digest('hex')}`;
    const early = message.at && new Date(message.at).getTime() < this.#since();
    if (!to || NOBODY.test(to) || early || message.labels.some((l) => SORTED.includes(l)) || this.seen.records.some((r) => r.key === key)) return true;
    const hour = this.now().getTime() - 60 * 60 * 1000;
    this.#drafted = this.#drafted.filter((at) => at > hour);
    if (this.#drafted.length >= MAX_DRAFTS_AN_HOUR) return false;
    this.#drafted.push(this.now().getTime());
    const state = await this.#draft(key, { ...message, to });
    if (state) this.seen.append({ key, state, at: this.now().toISOString() });
    return true;
  }

  async #draft(key, message) {
    try {
      return (await this.replica.draftMail(message)).state;
    } catch (error) {
      this.problem = error.message;
      const times = (this.#failed.get(key) ?? 0) + 1;
      this.#failed.set(key, times);
      if (times < TRIES) return null;
      this.#failed.delete(key);
      return 'failed';
    }
  }
}
