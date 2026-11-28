import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { GitHub, makeAbilities } from './abilities.js';
import { Awake } from './awake.js';
import { Calendar } from './calendar.js';
import { Config } from './config.js';
import { familyDinner } from './dinner.js';
import { Drive } from './drive.js';
import { Gate } from './gate.js';
import { callConnector, listConnectors } from './gateway.js';
import { Graph } from './graph.js';
import { HeldLog } from './heldlog.js';
import { GitHubHook } from './hooks.js';
import { factHas, has } from './leaveout.js';
import { Log } from './log.js';
import { Machine, MachineError, SavePoints } from './machine.js';
import { Mail, MailWatch } from './mail.js';
import { Meetings } from './meetings.js';
import { Model } from './model.js';
import { Notion } from './notion.js';
import { Owner, SignInError } from './owner.js';
import { ProfileError, Profiles } from './profiles.js';
import { Receipts } from './receipts.js';
import { Replica, STYLE } from './replica.js';
import { SealedLog } from './sealed.js';
import { Slack } from './slack.js';
import { SleepDiary } from './sleep.js';
import { Telegram } from './telegram.js';
import { AbilityError } from './trouble.js';
import { Watch } from './watch.js';

const CONNECTORS_MS = 60_000;
const TICK_MS = 30_000;
const CHAT_TURNS = 20;
const MAX_THREADS = 200;
const MAX_SEEN = 2000;
const HOUR_MS = 60 * 60 * 1000;
// Readers cost money for each profile.
const READS_PER_DAY = 20;
// The longest the owner may leave the memory open in one go.
export const MAX_UNLOCK_HOURS = 24 * 7;

// What a new replica may do before its owner has said anything: answer with open facts and take notes, up to a limit.
const FIRST_RULES = [{ action: 'answer', effect: 'allow', perDay: 100 }, { action: 'note.leave', effect: 'allow', perDay: 30 }];

const hash = (text) => createHash('sha256').update(text).digest('hex');
// Each connected coding agent may ask this many questions a day; each one is a model call.
const AGENT_ASKS_PER_DAY = 300;
// Each proposed fact is a message to the owner.
const AGENT_PROPOSALS_PER_DAY = 20;
const AGENT_WAITING = 5;
// Each time another replica asks for is a message to the owner, so only a few may wait at once.
const MEETINGS_WAITING = 5;
// Past selves at the family dinner: the five save points the Sprite keeps mounted.
const PAST_SELVES = 5;
const DIARY_SLEEPS = 200;

// No Sprite under tests and laptops: server.js hands in the real machine, so a test never makes a real save point.
function noMachine() {
  const machine = new Machine({ run: async () => { throw Object.assign(new Error('sprite-env is not here'), { code: 'ENOENT' }); } });
  machine.available = false;
  return machine;
}

export class Agent {
  #connectors = { at: 0, list: [] };
  #chat = [];
  #timers = [];
  #polling = false;
  #reads = [];
  #helperAsks = new Map();

  constructor({ dir, list = listConnectors, call = callConnector, awake = new Awake(), machine = noMachine(), examples = null, now = () => new Date(), fetchImpl, page }) {
    const file = (name) => join(dir, name);
    Object.assign(this, { list, awake, machine, now });
    this.saves = new SavePoints({ machine, log: new Log(file('saves.jsonl')), now });
    this.sleep = new SleepDiary({ log: new Log(file('sleep.jsonl')) });
    this.config = new Config(file('config.json'));
    this.owner = new Owner({ log: new Log(file('owner.jsonl')), codePath: file('setup-code'), now });
    this.receipts = new Receipts(new Log(file('receipts.jsonl')), { now });
    this.memory = new SealedLog(file('memory'), { now });
    this.mine = new Graph(this.memory, { now });
    this.letters = new SealedLog(file('letters'), { now });
    this.open = new Graph(new Log(file('open.jsonl')), { now });
    this.notes = new Log(file('notes.jsonl'));
    this.reminders = new Log(file('reminders.jsonl'));
    this.threads = new Log(file('threads.jsonl'));
    this.people = new Log(file('people.jsonl'));
    this.helpers = new Log(file('agents.jsonl'));
    this.seen = new Log(file('seen.jsonl'));

    this.github = new GitHub({ connector: () => this.connector('github'), call });
    this.slack = new Slack({ connector: (provider) => this.connector(provider), call });
    this.mail = new Mail({ connector: () => this.connector('composio'), account: () => this.config.get().mailAccount, call });
    this.calendar = new Calendar({ connector: () => this.connector('composio'), account: () => this.config.get().calendarAccount, call });
    this.notion = new Notion({ connector: () => this.connector('notion'), call });
    this.drive = new Drive({ connector: () => this.connector('composio'), account: () => this.config.get().driveAccount, call });
    // A time two replicas agreed meets the gate like any other act, so it is the owner's rules that say whether it waits.
    this.meetings = new Meetings({ log: new Log(file('meetings.jsonl')), calendar: this.calendar, config: this.config, examples, owner: () => this.owner.record, propose: (request) => this.gate.request(request), fetchImpl, now });
    this.abilities = makeAbilities({ github: this.github, slack: this.slack, mail: this.mail, notion: this.notion, drive: this.drive, meetings: this.meetings, config: this.config, notes: this.notes, reminders: this.reminders, mine: this.mine, examples, fetchImpl, now });
    this.gate = new Gate({
      rulesLog: new Log(file('rules.jsonl')),
      heldLog: new HeldLog({ plain: new Log(file('held.jsonl')), sealed: this.letters, isPrivate: (r) => r.action.startsWith('mail.') }),
      receipts: this.receipts,
      graph: this.mine,
      actions: Object.fromEntries(Object.entries(this.abilities).map(([name, ability]) => [name, ability.run])),
      describe: (action, params) => this.abilities[action].what(params),
      neverAlone: (action, params) => this.abilities[action].neverAlone ?? (params && has(this.config.get().leaveOut, ...Object.values(params)) ? 'it has a name you asked it to leave out' : null),
      onHeld: (held) => this.#ask(held),
      now,
    });
    this.model = new Model({ connector: () => this.connector('custom_api', this.config.get().modelConnector), model: () => this.config.get().model, listEffort: () => this.config.get().listEffort, call });
    this.replica = new Replica({ model: this.model, gate: this.gate, abilities: this.abilities, mine: this.mine, open: this.open, owner: () => this.owner.record, config: this.config, now });
    this.profiles = new Profiles({
      reader: () => this.connector('apify'),
      github: () => this.connector('github').catch((error) => {
        console.warn(`reading GitHub without the connector: ${error.message}`);
        return null;
      }),
      model: this.model,
      name: () => this.owner.record?.name,
      call,
      fetchImpl,
      page,
    });
    this.telegram = new Telegram({
      connector: () => this.connector('custom_api', this.config.get().telegramConnector),
      config: this.config,
      onText: (text) => this.#fromTelegram(text),
      onDecision: (decision) => this.#decideFromTelegram(decision),
      call,
      now,
    });
    this.watch = new Watch({ github: this.github, replica: this.replica, config: this.config, seen: this.seen, now });
    this.hook = new GitHubHook({ path: file('github-hook.json'), watch: this.watch, sleep: this.sleep, receipts: this.receipts, config: this.config, now });
    this.mailWatch = new MailWatch({ mail: this.mail, replica: this.replica, config: this.config, seen: this.seen, sealed: this.letters, now });
    if (!this.gate.rules.length && !this.receipts.log.records.length) this.gate.setRules(FIRST_RULES);
  }

  async connectors() {
    const at = this.now().getTime();
    if (at - this.#connectors.at > CONNECTORS_MS) this.#connectors = { at, list: await this.list() };
    return this.#connectors.list;
  }

  async connector(provider, name) {
    return (await this.connectors()).find((c) => c.provider === provider && (!name || c.name === name)) ?? null;
  }

  // Starts the parts that act without being asked.
  start() {
    const every = (ms, work) => {
      const timer = setInterval(() => work().catch((error) => console.error(error.message)), ms);
      this.#timers.push(timer);
    };
    every(TICK_MS, () => this.tick());
    every(1000, () => this.#poll());
    if (this.config.get().awake) this.awake.set(true);
  }

  stop() {
    this.#timers.forEach(clearInterval);
    this.#timers = [];
  }

  async tick() {
    this.sleep.beat(this.now());
    await this.#save(() => this.saves.nightly());
    this.gate.dropLapsed();
    await this.#remind();
    await this.watch.tick();
    await this.mailWatch.tick();
    if (this.seen.records.length > MAX_SEEN) this.seen.rewrite([...this.seen.records.filter((r) => r.repo), ...this.seen.records.filter((r) => r.key).slice(-MAX_SEEN / 2)]);
  }

  // One long poll at a time, and none at all until a bot is connected.
  async #poll() {
    if (this.#polling) return;
    this.#polling = true;
    try {
      await this.telegram.tick();
    } finally {
      this.#polling = false;
    }
  }

  async #remind() {
    const due = this.reminders.records.filter((r) => new Date(r.at) <= this.now());
    if (!due.length) return;
    this.reminders.rewrite(this.reminders.records.filter((r) => !due.includes(r)));
    for (const { reminder } of due) {
      this.notes.append({ at: this.now().toISOString(), from: 'reminder', note: reminder });
      await this.tell(`Reminder: ${reminder}`);
    }
  }

  // Reaches the owner where they chose. The page shows everything anyway, so a channel that is down loses nothing.
  async tell(text, heldId = null) {
    const { askOn, slackChannel } = this.config.get();
    try {
      if (askOn === 'telegram') await (heldId ? this.telegram.ask(text, heldId) : this.telegram.say(text));
      if (askOn === 'slack') await this.slack.post(slackChannel, text, { as: 'bot' });
    } catch (error) {
      this.receipts.add('not told', { channel: askOn, why: error.message });
    }
  }

  #ask(held) {
    const words = held.params[this.abilities[held.action].words];
    const ability = this.abilities[held.action];
    const what = ability.what(held.params);
    const { askOn } = this.config.get();
    const isMail = held.action.startsWith('mail.');
    // A Slack channel has other readers, and mail is private, so those get the line and the link, not the words.
    const text = askOn === 'slack' || isMail
      ? `${held.actor} needs your yes: ${what}\n${this.owner.record?.origin ?? ''}/owner`
      : `${held.actor} needs your yes: ${ability.shown?.(held.params) ?? what}${held.about ? `\n\n${held.about}` : ''}\n\n${words}`;
    // No approve button where the words cannot be read: what is approved is what was read.
    this.tell(text, isMail ? undefined : held.id);
  }

  // A save point is a safety net, not a condition: when the machine cannot make one, the work goes on and a receipt says so.
  async #save(make) {
    if (!this.machine.available) return null;
    try {
      const point = await make();
      if (point) this.receipts.add('saved', { id: point.id, comment: point.comment });
      return point;
    } catch (error) {
      if (!(error instanceof MachineError)) throw error;
      if (this.machine.available) this.receipts.add('not saved', { why: error.message });
      return null;
    }
  }

  async approve(id, words = null) {
    const held = this.gate.held().find((r) => r.id === id);
    const ability = held && this.abilities[held.action];
    // Approving would spend the proposal on a memory that cannot take it; it stays held until the memory is open.
    if (held?.action === 'memory.keep' && !this.memory.unlocked) throw new AbilityError('open your memory first: the fact is kept there');
    // What leaves the machine on the owner's yes can be undone on the machine at least: its state from just before.
    if (held && ability) await this.#save(() => this.saves.before(ability.what(held.params)));
    const before = held?.params?.[ability?.words] ?? '';
    const params = held?.params && words !== null && words.trim() !== before.trim() ? ability.check({ ...held.params, [ability.words]: words }) : null;
    const done = await this.gate.approve(id, params);
    if (done.state === 'done' && held.action === 'answer') this.#say(held.params.thread, 'replica', done.result);
    const learned = params ? await this.#learnFromEdit(before, params[ability.words]) : [];
    return { state: done.state, why: done.why, result: done.result, learned };
  }

  // The message is out by now; a model that fails here costs a lesson and nothing else.
  async #learnFromEdit(before, after) {
    try {
      return await this.replica.learnFromEdit(before, after);
    } catch (error) {
      console.warn(`nothing learned from the change: ${error.message}`);
      return [];
    }
  }

  decline(id) {
    const held = this.gate.decline(id);
    if (held.action === 'answer') this.#say(held.params.thread, 'replica', 'I cannot answer that one.');
  }

  async talk(text) {
    const before = new Set(this.gate.held().map((r) => r.id));
    const done = await this.replica.talk({ text, history: this.#chat });
    this.#chat = [...this.#chat, { role: 'user', content: text }, { role: 'assistant', content: done.reply }].slice(-CHAT_TURNS);
    // A time found in this talk waits as a request of its own, made inside the search for it. The talk shows it too.
    const found = this.gate.held().filter((r) => r.state === 'waiting' && r.action === 'meeting.set' && r.actor === 'owner' && !before.has(r.id))
      .map((r) => ({ id: r.id, state: 'held', why: r.why, action: r.action, what: this.abilities[r.action].what(r.params) }));
    return { ...done, did: [...done.did, ...found] };
  }

  // Choosing the account is the owner's yes to searches of it when they ask. Writing still waits for a yes each time.
  useMail(account) {
    this.config.set({ mailAccount: account, ...(account ? {} : { watchingMail: false }) });
    if (account && !this.gate.rules.some((r) => r.action === 'mail.find')) this.gate.setRules([...this.gate.rules, { action: 'mail.find', effect: 'allow', perDay: 100 }]);
  }

  // Switching a lookup on is the owner's yes to searches when they ask, as choosing the mail account is. A rule the
  // owner already set for it is left as it is.
  mayLook(action, perDay = 30) {
    if (!this.gate.rules.some((r) => r.action === action)) this.gate.setRules([...this.gate.rules, { action, effect: 'allow', perDay }]);
  }

  async readProfile(kind, value) {
    const at = this.now().getTime();
    this.#reads = this.#reads.filter((t) => t > at - 24 * HOUR_MS);
    if (this.#reads.length >= READS_PER_DAY) throw new ProfileError('that is enough reading for one day');
    this.#reads.push(at);
    const read = await this.profiles.read(kind, value);
    const { leaveOut } = this.config.get();
    const found = { ...read, facts: read.facts.filter((f) => !factHas(leaveOut, f)), habits: read.habits.filter((habit) => !has(leaveOut, habit)) };
    found.leftOut = read.facts.length + read.habits.length - found.facts.length - found.habits.length;
    this.receipts.add('read a profile', { what: found.from, found: found.facts.length });
    return found;
  }

  // The owner's pick of what was found. Until this nothing of it is written anywhere.
  keepProfile({ from, facts, habits }) {
    const picked = [...facts, ...habits.map((object) => ({ subject: 'owner', relation: STYLE, object }))].filter((f) => !factHas(this.config.get().leaveOut, f));
    picked.forEach((fact) => this.mine.learn({ ...fact, source: 'profile', from }));
    this.receipts.add('kept from a profile', { what: from, kept: picked.length });
    return { kept: picked.length };
  }

  forgetChat() {
    this.#chat = [];
  }

  /* ---------- its own computer ---------- */

  // Each part is asked for apart, so one the machine refuses still leaves the rest of the page.
  async machineView() {
    if (!this.machine.available) return { available: false };
    const asked = await Promise.allSettled([this.machine.info(), this.machine.services(), this.machine.usage(), this.machine.savePoints()]);
    asked.filter((a) => a.status === 'rejected').forEach((a) => console.error(`machine view: ${a.reason.message}`));
    const [info, services, usage, saves] = asked.map((a) => (a.status === 'fulfilled' ? a.value : null));
    const { sleeps, awakeSince, began } = this.sleep.recent(DIARY_SLEEPS);
    return {
      available: this.machine.available,
      ...info,
      up: usage?.uptime ?? null,
      disk: usage?.disk ?? null,
      memory: usage?.memory ?? null,
      services: services?.map(({ name, status, started_at: since, restarts }) => ({ name, status, since, restarts })) ?? null,
      sleep: { since: began, gaps: sleeps, awakeSince },
      saves: saves ? { count: saves.points.length, last: saves.points[0] ?? null } : null,
    };
  }

  // A save point from before the last key change holds the memory sealed with the retired key, so going back to it
  // would bring that key back to life.
  #lastReceipt(...kinds) {
    return this.receipts.log.records.findLast((r) => kinds.includes(r.kind))?.at ?? null;
  }

  // When the GitHub secret live at `at` was later replaced or turned off: going back would make it work again. A point
  // from before any secret, or while the hook was off, only turns the hook off, which brings nothing back.
  #hookChangedSince(at) {
    const changes = this.receipts.log.records.filter((r) => r.kind === 'hook secret made' || r.kind === 'hook off');
    const liveThen = changes.findLast((r) => r.at <= at)?.kind === 'hook secret made';
    return liveThen ? changes.find((r) => r.at > at)?.at ?? null : null;
  }

  // What going back to a point would bring back to life, if anything. Before the owner arrived the setup code still
  // worked; before a key, agent or invite was taken away, it still opened the door.
  #whyNotBack(at) {
    const shut = [
      [this.owner.record?.at, 'This is from before you became its owner'],
      [this.#lastReceipt('changed the key'), 'You made a new recovery key after this one'],
      [this.#lastReceipt('agent disconnected', 'uninvited'), 'You took away a key after this one'],
      [this.#hookChangedSince(at), 'You changed GitHub\'s secret after this one'],
    ];
    return shut.find(([when]) => when && at < when)?.[1] ?? null;
  }

  async savesView() {
    if (!this.machine.available) return { available: false };
    const { points } = await this.machine.savePoints();
    return { available: this.machine.available, points: points.map((p) => ({ ...p, ...(this.#whyNotBack(p.at) && { blocked: this.#whyNotBack(p.at) }) })) };
  }

  async saveNow(comment) {
    const point = await this.machine.save(comment);
    this.receipts.add('saved', { id: point.id, comment: point.comment });
    return point;
  }

  // Only with a fresh touch of the owner's passkey: going back rewinds everything, receipts too. The present is saved
  // first and is the one record of the move that outlives it.
  async goBack(id, answer) {
    if (!this.machine.available) throw new MachineError('Only on a Sprite');
    try {
      this.owner.confirm(answer);
    } catch (error) {
      // Said as a refusal, not as "signed out": the owner is still signed in, only this touch did not count.
      if (error instanceof SignInError) throw new AbilityError(`the passkey did not check out (${error.message})`, { cause: error });
      throw error;
    }
    const { points } = await this.savesView();
    const point = points.find((p) => p.id === id);
    if (!point) throw new MachineError('That save point is not there');
    if (point.blocked) throw new AbilityError(`${point.blocked}: going back would undo that`);
    await this.saveNow(`Before going back to ${point.id}`);
    this.lock();
    return this.machine.restore(point.id);
  }

  // Today's self and up to five past ones answer the same question.
  async dinner(question) {
    const { points } = this.machine.available ? await this.machine.savePoints() : { points: [] };
    const past = points.slice(0, PAST_SELVES).map((p) => ({ id: p.id, at: p.at, facts: this.machine.pastOpenFacts(p.id) })).filter((p) => p.facts !== null);
    // Past selves keep only what today's self still has, so leaving a name out today leaves it out of them too.
    const { leaveOut } = this.config.get();
    const selves = [{ id: 'today', at: this.now().toISOString(), facts: this.open.facts.filter((f) => !factHas(leaveOut, f)) }, ...past];
    return { selves: await familyDinner({ model: this.model, question, selves, now: this.now(), owner: this.owner.record?.name ?? 'the owner' }) };
  }

  lock() {
    this.memory.lock();
    this.letters.lock();
    this.forgetChat();
  }

  // A new key for someone who may have shown the old one. Both logs are tried with the old key first, so a wrong one
  // changes neither. Every other passkey's copy of the old key goes: it opens nothing any more.
  // No save point first: going back to one would bring back the old key, the one the owner meant to retire.
  newKey({ oldKey, newKey, passkey, wrapped, hours }) {
    if (!(hours > 0 && hours <= MAX_UNLOCK_HOURS)) throw new AbilityError(`between 1 and ${MAX_UNLOCK_HOURS} hours`);
    const logs = [this.memory, this.letters].filter((log) => log.enrolled);
    logs.forEach((log) => log.unlock(oldKey, { forMs: 60_000 }));
    logs.forEach((log) => log.changeKey(oldKey, newKey));
    this.owner.rewrap(passkey, wrapped);
    this.forgetChat();
    this.receipts.add('changed the key', {});
    this.unlock(newKey, hours);
  }

  unlock(key, hours) {
    if (!(hours > 0 && hours <= MAX_UNLOCK_HOURS)) throw new TypeError(`between 1 and ${MAX_UNLOCK_HOURS} hours`);
    this.memory.unlock(key, { forMs: hours * HOUR_MS });
    if (!this.letters.enrolled) this.letters.enroll(key);
    this.letters.unlock(key, { forMs: hours * HOUR_MS });
    this.receipts.add('unlocked', { until: this.memory.unlockedUntil });
  }

  async #fromTelegram(text) {
    const { reply, learned } = await this.talk(text);
    return learned.length ? `${reply}\n\nLearned: ${learned.map((f) => `${f.subject} ${f.relation} ${f.object}`).join('; ')}` : reply;
  }

  async #decideFromTelegram({ id, yes, words = null }) {
    try {
      if (!yes) {
        this.decline(id);
        return 'Declined.';
      }
      const { state, why, learned } = await this.approve(id, words);
      if (state !== 'done') return `It did not work: ${why}`;
      return learned.length ? `Sent. Learned: ${learned.map((f) => f.object).join('; ')}` : 'Sent.';
    } catch (error) {
      return `Not done: ${error.message}`;
    }
  }

  // Moves a fact between what only the owner hears and what anyone may hear.
  setOpen(id, isOpen) {
    const [from, to] = isOpen ? [this.mine, this.open] : [this.open, this.mine];
    const fact = from.facts.find((f) => f.id === id);
    if (!fact) throw new Error('no such fact');
    to.learn({ ...fact, source: 'owner' });
    from.forget(id);
    this.receipts.add(isOpen ? 'opened a fact' : 'closed a fact', { id });
  }

  // A person the owner knows gets a link of their own. Without one a visitor is "visitor", whatever name they type, so
  // a rule the owner made for a friend cannot be used by someone claiming to be them.
  invite(name) {
    const clean = String(name ?? '').trim().slice(0, 60);
    // Names the gate already uses for someone else.
    if (!clean || /^(owner|visitor|reminder|github:.*)$/i.test(clean) || this.people.records.some((p) => p.name === clean)) throw new Error('a new name is needed');
    const key = randomBytes(18).toString('base64url');
    this.people.append({ name: clean, key: hash(key), at: this.now().toISOString() });
    return key;
  }

  uninvite(name) {
    this.people.rewrite(this.people.records.filter((p) => p.name !== name));
    this.receipts.add('uninvited', { name });
  }

  async askReplica(to, question) {
    const params = this.abilities['replica.ask'].check({ to, question });
    const done = await this.gate.byOwner({ action: 'replica.ask', params });
    if (done.state === 'refused') throw new AbilityError(done.why);
    if (done.state !== 'done') throw Object.assign(new Error(`the other replica did not answer: ${done.why}`), { status: 502 });
    return { reply: done.result };
  }

  /* ---------- times with other replicas ---------- */

  // Another replica asks which of its times suit, or names the one its owner took (`pick`). No model reads any of it.
  // An owner who has not allowed this by a rule is not asked each time: the one who asked will not come back for the
  // answer, so to them the door is closed.
  async meet({ from, about, minutes, slots, pick = null, key = null }) {
    const person = key ? this.people.records.find((p) => p.key === hash(key)) : null;
    const actor = person ? person.name : 'visitor';
    const asked = this.abilities['meeting.answer'].check({ from: person?.name ?? from, about, minutes, slots: pick === null ? slots : [pick] });
    if (!this.gate.allows({ actor, action: 'meeting.answer', params: asked })) return { state: 'closed' };
    const done = await this.gate.request({ actor, action: 'meeting.answer', params: asked });
    if (done.state !== 'done') return { state: 'closed' };
    if (pick === null) return { state: 'done', slots: done.result };
    return done.result.length ? this.#takeMeeting({ actor, ...asked, start: done.result[0] }) : { state: 'refused' };
  }

  // The time the other owner took. Here it is one more request to the gate, so this owner says yes on their side too.
  async #takeMeeting({ actor, from, about, minutes, start }) {
    const waiting = this.gate.held().filter((r) => r.state === 'waiting' && r.action === 'meeting.set' && r.actor === actor);
    if (waiting.some((r) => r.params.start === start && r.params.name === from)) return { state: 'held' };
    if (waiting.length >= MEETINGS_WAITING) return { state: 'refused' };
    const params = this.abilities['meeting.set'].check({ name: from, about, start, minutes, offered: [start], yes: [start] });
    // Without a key of their own, who they speak for is only what they say.
    const who = actor === 'visitor' ? `A replica that says it speaks for ${from}` : `${from}'s replica`;
    const done = await this.gate.request({ actor, action: 'meeting.set', params, about: `${who} asks for this time` });
    return { state: done.state === 'done' || done.state === 'held' ? done.state : 'refused' };
  }

  /* ---------- the owner's own agents, through the MCP door ---------- */

  // The key is shown once; the machine keeps only its hash.
  connectHelper(name) {
    const clean = String(name ?? '').trim().slice(0, 40);
    if (!clean || this.helpers.records.some((r) => r.name === clean)) throw new AbilityError('a new name is needed');
    const id = randomBytes(6).toString('hex');
    const key = `pdr_${randomBytes(24).toString('base64url')}`;
    this.helpers.append({ id, name: clean, key: hash(key), at: this.now().toISOString() });
    this.receipts.add('agent connected', { name: clean });
    return { id, name: clean, key };
  }

  disconnectHelper(id) {
    const helper = this.helpers.records.find((r) => r.id === id);
    if (!helper) throw new AbilityError('that agent is not connected');
    this.helpers.rewrite(this.helpers.records.filter((r) => r !== helper));
    this.receipts.add('agent disconnected', { name: helper.name });
  }

  helperWith(key) {
    return typeof key === 'string' && key ? this.helpers.records.find((r) => r.key === hash(key)) ?? null : null;
  }

  async helperAsks(helper, question) {
    const today = this.now().toISOString().slice(0, 10);
    for (const counted of this.#helperAsks.keys()) if (!counted.endsWith(today)) this.#helperAsks.delete(counted);
    const day = `${helper.id}:${today}`;
    const count = (this.#helperAsks.get(day) ?? 0) + 1;
    if (count > AGENT_ASKS_PER_DAY) throw new AbilityError(`${helper.name} has asked ${AGENT_ASKS_PER_DAY} times today`);
    this.#helperAsks.set(day, count);
    this.receipts.add('agent asked', { name: helper.name });
    return this.replica.forAgent({ name: helper.name, text: question });
  }

  // What an agent learned about the owner is only a proposal: it meets the gate, and the owner decides. Each one
  // reaches the owner, so an agent gets a few a day and a few waiting at once.
  async helperProposes(helper, fact) {
    const params = this.abilities['memory.keep'].check(fact);
    const actor = `agent:${helper.name}`;
    const waiting = this.gate.held().filter((r) => r.state === 'waiting' && r.actor === actor);
    if (waiting.some((r) => JSON.stringify(r.params) === JSON.stringify(params))) return 'That one already waits for the owner\'s yes.';
    if (waiting.length >= AGENT_WAITING) throw new AbilityError(`${AGENT_WAITING} of ${helper.name}'s facts already wait for the owner`);
    const today = this.now().toISOString().slice(0, 10);
    const proposedToday = this.receipts.log.records.filter((r) => r.kind === 'held' && r.detail.actor === actor && r.at.startsWith(today)).length;
    if (proposedToday >= AGENT_PROPOSALS_PER_DAY) throw new AbilityError(`${helper.name} has proposed ${AGENT_PROPOSALS_PER_DAY} facts today`);
    const done = await this.gate.request({ actor, action: 'memory.keep', params, about: `${helper.name} learned this while working for you` });
    if (done.state === 'held') return 'It waits for the owner\'s yes.';
    return done.state === 'done' ? 'The owner\'s rules let it keep that.' : `Not kept: ${done.why}`;
  }

  async ask({ text, thread, key }) {
    const person = key ? this.people.records.find((p) => p.key === hash(key)) : null;
    const id = this.threads.records.some((t) => t.thread === thread) ? thread : randomBytes(18).toString('base64url');
    const history = this.thread(id).slice(-8).map(({ from, text: said }) => ({ role: from === 'replica' ? 'assistant' : 'user', content: said }));
    const actor = person ? person.name : 'visitor';
    const done = await this.replica.answer({ actor, name: person ? person.name : 'A visitor whose name is not checked', text, thread: id, history });
    this.#say(id, 'them', text);
    if (done.state === 'done') this.#say(id, 'replica', done.result);
    return { thread: id, state: done.state, did: done.did.map((d) => ({ what: d.what, state: d.state })), messages: this.thread(id) };
  }

  thread(id) {
    return this.threads.records.filter((t) => t.thread === id).map(({ from, text, at }) => ({ from, text, at }));
  }

  #say(thread, from, text) {
    this.threads.append({ thread, from, text, at: this.now().toISOString() });
    const ids = [...new Set(this.threads.records.map((t) => t.thread))];
    if (ids.length > MAX_THREADS) this.threads.rewrite(this.threads.records.filter((t) => ids.slice(-MAX_THREADS).includes(t.thread)));
  }
}
