import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tasks } from './awake.js';

// GitHub allows payloads up to 25 MB; an issue or a comment is far below one.
const MAX_BODY = 1024 * 1024;
// Calls that cost a receipt and a look, in any one minute. A busy repository sends bursts, and one look reads them all.
const PER_MINUTE = 20;
const MINUTE_MS = 60_000;
// A thawed process beats at once, and a restarted one started seconds before the call reached it, so the sleep a call
// ended finished moments before it.
const JUST_WOKE_MS = 60_000;
const WAKES_SHOWN = 5;
// The events, and their actions, that can bring someone's new words. The rest change nothing it would answer.
const TAKES = { issues: ['opened'], issue_comment: ['created'] };
// Held while it looks. A crash lets go by itself when it runs out.
const TASK = '/v1/tasks/github-hook';
const HOLD = '10m';

export class HookError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readBody(request) {
  if (Number(request.headers['content-length']) > MAX_BODY) throw new HookError(413, 'too much');
  const parts = [];
  let size = 0;
  for await (const part of request) {
    size += part.length;
    if (size > MAX_BODY) throw new HookError(413, 'too much');
    parts.push(part);
  }
  return Buffer.concat(parts);
}

function parse(request, body) {
  if (!/^application\/json\b/.test(request.headers['content-type'] ?? '')) throw new HookError(415, 'choose application/json as the content type');
  try {
    const value = JSON.parse(body.toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch (error) {
    throw new HookError(400, `not JSON: ${error.message}`);
  }
  throw new HookError(400, 'send an object');
}

const ignored = (why) => ({ status: 202, value: { ignored: why } });

// GitHub calls this replica's address when someone writes in a repository it looks after, and the call alone wakes a
// sleeping Sprite. This checks the call is GitHub's, looks at once, and lets the machine nap again after.
// The secret is GitHub's and this machine's, not the owner's: it is kept plain so it works while the memory is locked.
export class GitHubHook {
  #kept;
  #recent = [];
  #working = 0;

  constructor({ path, watch, sleep, receipts, config, now = () => new Date(), call = tasks }) {
    Object.assign(this, { path, watch, sleep, receipts, config, now, call });
    this.#kept = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
  }

  status() {
    return { on: Boolean(this.#kept), since: this.#kept?.at ?? null, wakes: this.#wakes(WAKES_SHOWN).map(({ at, detail }) => ({ at, ...detail })) };
  }

  // Shown to the owner this once, to paste into GitHub. A new one retires the old at once.
  make() {
    const kept = { secret: randomBytes(32).toString('hex'), at: this.now().toISOString() };
    writeFileSync(`${this.path}.tmp`, JSON.stringify(kept), { mode: 0o600, flush: true });
    renameSync(`${this.path}.tmp`, this.path);
    this.#kept = kept;
    this.receipts.add('hook secret made', {});
    return { secret: kept.secret };
  }

  off() {
    rmSync(this.path, { force: true });
    this.#kept = null;
    this.receipts.add('hook off', {});
  }

  // What GitHub is answered, and the look to run once it has the answer: it waits ten seconds at most.
  async deliver(request) {
    if (!this.#kept) throw new HookError(403, 'turned off on the replica\'s Machine page');
    const body = await readBody(request);
    if (!this.#isSigned(request.headers['x-hub-signature-256'], body)) throw new HookError(401, 'the signature does not match the secret');
    const event = request.headers['x-github-event'];
    if (event !== 'ping' && !Object.hasOwn(TAKES, event)) return ignored(`it takes no ${event ?? 'unnamed'} events`);
    const payload = parse(request, body);
    const repo = this.#listed(payload.repository?.full_name);
    if (!repo) return ignored(`${payload.repository?.full_name ?? 'that'} is not one of the repositories it looks after`);
    if (event !== 'ping' && !TAKES[event].includes(payload.action)) return ignored('nothing new to answer');
    if (event !== 'ping' && !this.config.get().watching) return ignored('watching is off');
    this.#count();
    this.receipts.add('woke for', { repo, event, number: event === 'ping' ? null : payload.issue?.number ?? null, asleepFor: this.#asleepFor() });
    if (event === 'ping') return { status: 200, value: { ok: true } };
    return { status: 202, value: { ok: true }, work: () => this.#awakeWhile(() => this.watch.tick()) };
  }

  #isSigned(header, body) {
    // "sha256=" and 64 hex digits: GitHub's HMAC-SHA256 of the raw body, keyed with the secret.
    const given = /^sha256=([0-9a-f]{64})$/i.exec(header ?? '')?.[1];
    return Boolean(given) && timingSafeEqual(Buffer.from(given, 'hex'), createHmac('sha256', this.#kept.secret).update(body).digest());
  }

  // GitHub spells the name as the repository does; the owner may have typed it in other letters.
  #listed(name) {
    if (typeof name !== 'string') return null;
    return this.config.get().repos.find((repo) => repo.toLowerCase() === name.toLowerCase()) ?? null;
  }

  #count() {
    const now = this.now().getTime();
    this.#recent = this.#recent.filter((at) => at > now - MINUTE_MS);
    if (this.#recent.length >= PER_MINUTE) throw new HookError(429, 'too many calls this minute');
    this.#recent.push(now);
  }

  // Seconds it slept before this call, or 0 if it was up. The beat records a sleep that has just ended; a tick may have
  // beaten first, so one that ended a moment ago counts as well, unless an earlier call already took it.
  #asleepFor() {
    const now = this.now();
    this.sleep.beat(now);
    const [last] = this.sleep.recent(1).sleeps;
    if (!last || now - new Date(last.to) > JUST_WOKE_MS) return 0;
    if (this.#wakes(1).some((wake) => wake.at >= last.to)) return 0;
    return Math.round((new Date(last.to) - new Date(last.from)) / 1000);
  }

  #wakes(count) {
    const { records } = this.receipts.log;
    const found = [];
    for (let i = records.length - 1; i >= 0 && found.length < count; i -= 1) if (records[i].kind === 'woke for') found.push(records[i]);
    return found;
  }

  // A Sprite naps when nothing holds it, and a look that drafts waits on the model for a while.
  async #awakeWhile(work) {
    this.#working += 1;
    await this.#hold('PUT', { expire: HOLD });
    try {
      return await work();
    } finally {
      this.#working -= 1;
      if (!this.#working) await this.#hold('DELETE');
    }
  }

  async #hold(method, body) {
    try {
      const status = await this.call(method, TASK, body);
      if (status < 200 || status >= 300) console.warn(`holding the Sprite awake: it answered ${status}`);
    } catch (error) {
      // Not on a Sprite: nothing naps here, so there is nothing to hold.
      if (error.code !== 'ENOENT') console.warn(`holding the Sprite awake: ${error.message}`);
    }
  }
}
