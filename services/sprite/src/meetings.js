import { DEFAULT_HOURS, agreed, checkSlots, freeTimes, offer, suiting, taken } from './meet.js';
import { AbilityError } from './trouble.js';
import { friendly } from './when.js';

const MINUTE = 60_000;
const WEEK = 7 * 24 * 60 * MINUTE;
// Another replica's answer is a short list of times. Past this it is not an answer.
const MAX_ANSWER_BYTES = 16 * 1024;
const PEER_MS = 30_000;
// Meetings long past are of no use for finding the next one.
const KEPT = 200;

// "Thu 3 Dec, 11:30 to 11:40", on the owner's own clock.
export function span(start, minutes, zone) {
  const end = friendly(new Date(new Date(start).getTime() + minutes * MINUTE).toISOString(), zone);
  return `${friendly(start, zone)} to ${end.slice(-5)}`;
}

// Meetings the owner's replica agrees with other replicas. It keeps the ones that were set, so the same time is not
// given twice, and it is the only part that talks to another replica about times. `propose` puts a meeting before the
// gate, so a time two replicas agreed still waits for the owner unless a rule of theirs says otherwise.
export class Meetings {
  constructor({ log, calendar, config, examples = null, owner, propose, fetchImpl = fetch, now = () => new Date() }) {
    Object.assign(this, { log, calendar, config, examples, owner, propose, fetchImpl, now });
  }

  get hours() {
    return this.config.get().meetHours ?? DEFAULT_HOURS;
  }

  // What is set and still ahead, soonest first.
  ahead() {
    const now = this.now().toISOString();
    return this.log.records.filter((m) => taken(m).end > now).sort((a, b) => a.start.localeCompare(b.start));
  }

  // The owner's calendar is asked only when it is connected; without it the hours and the meetings set here decide.
  async #busy() {
    const mine = this.ahead().map(taken);
    if (!this.calendar?.on()) return mine;
    const now = this.now();
    return [...mine, ...(await this.calendar.busy(now.toISOString(), new Date(now.getTime() + WEEK).toISOString()))];
  }

  nameOf(to) {
    return to.startsWith('https://') ? new URL(to).host : this.examples?.list().find((p) => p.slug === to)?.name ?? to;
  }

  // Runs as "meeting.plan". A few of the owner's free times go to the other replica; the first it says yes to is put
  // before the gate as a meeting to set.
  async plan({ with: to, about, minutes }, { actor }) {
    const { timeZone } = this.config.get();
    const name = this.nameOf(to);
    const offered = offer(freeTimes({ now: this.now(), zone: timeZone, hours: this.hours, busy: await this.#busy(), minutes }), timeZone);
    if (!offered.length) throw new AbilityError('there is no free time in your meeting hours in the week ahead');
    const answer = await this.#ask(to, { from: this.owner()?.name ?? 'Someone', about, minutes, slots: offered });
    if (answer?.state !== 'done') return `${name}'s replica did not say which times suit: its owner has not allowed that.`;
    let yes;
    try {
      yes = checkSlots(answer.slots);
    } catch (error) {
      throw new AbilityError(`the answer from ${name}'s replica was not a list of times`, { cause: error });
    }
    const start = agreed(offered, yes);
    if (!start) return `No time in the week ahead suits both: ${name}'s replica took none of the ${offered.length} times offered.`;
    const when = span(start, minutes, timeZone);
    const done = await this.propose({ actor, action: 'meeting.set', params: { with: to, name, about, start, minutes, offered, yes: yes.filter((time) => offered.includes(time)) }, about: `${name}'s replica said yes to this time` });
    if (done.state === 'held') return `${when} suits both. It waits for the owner's yes before it is set.`;
    return done.state === 'done' ? `${when} suits both, and it is set.` : `${when} suits both, but it was not set: ${done.why}`;
  }

  // Runs as "meeting.answer": which of the times another replica offered suit this owner.
  async answer({ minutes, slots }) {
    return suiting({ slots, now: this.now(), zone: this.config.get().timeZone, hours: this.hours, busy: await this.#busy(), minutes });
  }

  // Runs as "meeting.set", after the owner's yes or by their rule. `with` is the replica to tell, or null when the
  // other replica is the one that asked.
  async set({ with: to = null, name, about, start, minutes }) {
    const [still] = await this.answer({ minutes, slots: [start] });
    if (!still) throw new AbilityError('that time is past or no longer free');
    this.log.append({ start, minutes, with: name, about, at: this.now().toISOString() });
    if (this.log.records.length > KEPT) this.log.rewrite(this.log.records.slice(-KEPT));
    const notes = ['set'];
    if (to) notes.push(await this.#tell(to, { name, about, start, minutes }));
    if (this.calendar?.on()) notes.push(await this.#toCalendar({ name, about, start, minutes }));
    return notes.filter(Boolean).join('; ');
  }

  // The meeting stands once the owner said yes. If the other replica cannot be told, the owner reads that here.
  async #tell(to, { name, about, start, minutes }) {
    try {
      const told = await this.#ask(to, { from: this.owner()?.name ?? 'Someone', about, minutes, slots: [start], pick: start });
      return told?.state === 'done' ? `${name}'s replica has it too` : told?.state === 'held' ? `${name}'s replica asks its owner` : `${name}'s replica did not take it`;
    } catch (error) {
      if (!(error instanceof AbilityError)) throw error;
      return `${name}'s replica could not be told: ${error.message}`;
    }
  }

  async #toCalendar({ name, about, start, minutes }) {
    try {
      await this.calendar.add({ title: `${name}: ${about}`, start, minutes });
      return 'it is in your calendar';
    } catch (error) {
      if (!(error instanceof AbilityError)) throw error;
      return `your calendar did not take it: ${error.message}`;
    }
  }

  #ask(to, body) {
    if (!to.startsWith('https://')) {
      const example = this.examples?.get(to);
      if (!example) throw new AbilityError(`there is no example ${to} here any more`);
      return example.meet(body);
    }
    return this.#askAddress(to, body);
  }

  // Server to server, as a question to another replica goes: its own address as Origin, no cookie, and only the times.
  async #askAddress(origin, body) {
    let response;
    try {
      response = await this.fetchImpl(`${origin}/meet`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(PEER_MS) });
    } catch (error) {
      throw new AbilityError(`the replica at ${origin} could not be reached: ${error.message}`, { cause: error });
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new AbilityError(`the replica at ${origin} said no (${response.status})`);
    }
    const text = await response.text();
    if (text.length > MAX_ANSWER_BYTES) throw new AbilityError(`the replica at ${origin} sent more than an answer`);
    try {
      return JSON.parse(text);
    } catch (error) {
      // Not with the parser's message: it quotes what it could not read.
      throw new AbilityError(`the answer from ${origin} was not readable`, { cause: error });
    }
  }
}
