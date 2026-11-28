import { createHash, randomUUID } from 'node:crypto';
import { checkRule, decide } from './policy.js';
import { LockedError } from './sealed.js';

// An old request may no longer be what the owner wants done, so it lapses.
const HOLD_MS = 48 * 60 * 60 * 1000;
// Same choice this many times in a row, for the same action and actor, before a rule is suggested.
const SUGGEST_AFTER = 3;

const mark = (params) => createHash('sha256').update(JSON.stringify(params)).digest('hex');

export class Gate {
  constructor({ rulesLog, heldLog, receipts, graph, actions, describe = (action) => action, neverAlone = () => null, onHeld = () => {}, now = () => new Date() }) {
    Object.assign(this, { rulesLog, heldLog, receipts, graph, actions, describe, neverAlone, onHeld, now });
  }

  get rules() {
    return this.rulesLog.records;
  }

  // Called from the owner's own screens only. Nothing the model or an outsider can reach calls it.
  setRules(rules) {
    rules.forEach(checkRule);
    this.rulesLog.rewrite(rules);
    this.receipts.add('rules', { rules });
  }

  // The latest record of each held request.
  // Drafts of mail are kept apart from the rest (sealed, see agent.js), so the log gives them last whenever they were
  // asked. The owner reads them in the order they were asked.
  held() {
    const latest = new Map();
    this.heldLog.records.forEach((r) => latest.set(r.id, r));
    return [...latest.values()].sort((a, b) => a.at.localeCompare(b.at)).map((r) => (r.state === 'waiting' && this.now() - new Date(r.at) > HOLD_MS ? { ...r, state: 'lapsed' } : r));
  }

  #usedToday(action, actor) {
    const today = this.now().toISOString().slice(0, 10);
    return this.receipts.log.records.filter((r) => r.kind === 'done' && r.at.startsWith(today)
      && r.detail.action === action && r.detail.actor === actor).length;
  }

  // A receipt names what happened and carries the hash of the exact words, not the words: receipts are kept for good
  // on a disk that is not locked.
  #detail({ actor, action, params }) {
    return { actor, action, what: this.describe(action, params), words: mark(params) };
  }

  // `careful` is set once the model has read words of someone else's: from then on no rule lets it act unseen.
  async request({ actor, action, params = {}, about, careful = false }) {
    if (!Object.hasOwn(this.actions, action)) {
      this.receipts.add('refused', { actor, action, why: 'no such ability' });
      return { state: 'refused', why: 'no such ability' };
    }
    const detail = this.#detail({ actor, action, params });
    const decided = decide(this.rules, { action, actor, usedToday: this.#usedToday(action, actor) });
    const { effect, why } = decided.effect !== 'allow' ? decided
      : careful ? { effect: 'ask', why: 'it had just read words of someone else' }
        : this.neverAlone(action, params) ? { effect: 'ask', why: this.neverAlone(action, params) } : decided;
    if (effect === 'deny') {
      this.receipts.add('refused', { ...detail, why });
      return { state: 'refused', why };
    }
    if (effect === 'ask') {
      const held = { id: randomUUID(), actor, action, params, why, ...(about && { about }), state: 'waiting', at: this.now().toISOString() };
      this.heldLog.append(held);
      this.receipts.add('held', { id: held.id, ...detail, why });
      this.onHeld(held);
      return { state: 'held', id: held.id, why };
    }
    return this.#run({ actor, action, params, why });
  }

  // Whether a request would run at once under the rules as they stand. It changes nothing and leaves no receipt. It is
  // for a door whose caller will not come back: there, an answer held for the owner would reach no one.
  allows({ actor, action, params = {} }) {
    if (!Object.hasOwn(this.actions, action)) return false;
    return decide(this.rules, { action, actor, usedToday: this.#usedToday(action, actor) }).effect === 'allow' && !this.neverAlone(action, params);
  }

  // The owner's own click on their page is their yes, so nothing waits and no one is asked. A rule that says no still
  // stops it, and it leaves a receipt like any other act.
  async byOwner({ action, params }) {
    const actor = 'owner';
    const { effect, why } = decide(this.rules, { action, actor, usedToday: this.#usedToday(action, actor) });
    if (effect === 'deny') {
      this.receipts.add('refused', { ...this.#detail({ actor, action, params }), why });
      return { state: 'refused', why };
    }
    return this.#run({ actor, action, params, why: 'asked by the owner on their page', auto: false });
  }

  async #run({ id, actor, action, params, why, auto = !id }) {
    const detail = { ...(id && { id }), ...this.#detail({ actor, action, params }), why };
    try {
      const result = await this.actions[action](params, { actor, auto });
      this.receipts.add('done', detail);
      return { state: 'done', result };
    } catch (error) {
      this.receipts.add('failed', { ...detail, error: error.message });
      return { state: 'failed', why: error.message };
    }
  }

  #take(id) {
    const held = this.held().find((r) => r.id === id);
    if (!held) throw new Error('no such request');
    if (held.state !== 'waiting') throw new Error(`already ${held.state}`);
    return held;
  }

  // Its words leave the disk with the decision: they were kept only so the owner could read them.
  #settle({ id, actor, action, at }, state) {
    this.heldLog.rewrite([...this.heldLog.records.filter((r) => r.id !== id), { id, actor, action, at, state }]);
  }

  dropLapsed() {
    this.held().filter((r) => r.state === 'lapsed' && r.params).forEach((r) => this.#settle(r, 'lapsed'));
  }

  // The owner may decide while their memory is locked. The decision stands; only the lesson is lost, and a receipt
  // says so.
  #learn(id, fact) {
    try {
      this.graph.learn(fact);
    } catch (error) {
      if (!(error instanceof LockedError)) throw error;
      this.receipts.add('not learned', { id, why: error.message });
    }
  }

  // What the owner read is what runs: the saved request, or the words they put in its place. It is marked before it
  // runs: a stop in between leaves it approved and not done, which is safer than doing it twice.
  async approve(id, params = null) {
    const held = this.#take(id);
    if (!Object.hasOwn(this.actions, held.action)) throw new Error('that ability is gone');
    this.#settle(held, 'approved');
    this.#learn(id, { subject: 'owner', relation: `approved ${held.action} for`, object: held.actor, source: 'approval' });
    const done = await this.#run({ ...held, params: params ?? held.params, why: params ? 'changed and approved by the owner' : 'approved by the owner' });
    return { ...done, held };
  }

  decline(id) {
    const held = this.#take(id);
    this.#settle(held, 'declined');
    this.#learn(id, { subject: 'owner', relation: `declined ${held.action} for`, object: held.actor, source: 'decline' });
    this.receipts.add('declined', { id, actor: held.actor, action: held.action });
    return held;
  }

  // Learns from choices but changes nothing by itself: the owner accepts a suggestion with setRules.
  suggestions() {
    const runs = new Map();
    for (const { actor, action, state } of this.heldLog.records) {
      if (state !== 'approved' && state !== 'declined') continue;
      const id = JSON.stringify([action, actor]);
      const run = runs.get(id);
      runs.set(id, run?.state === state ? { ...run, times: run.times + 1 } : { actor, action, state, times: 1 });
    }
    return [...runs.values()]
      .filter((run) => run.times >= SUGGEST_AFTER)
      .map(({ actor, action, state, times }) => ({ rule: { action, actor, effect: state === 'approved' ? 'allow' : 'deny' }, times }))
      .filter(({ rule }) => decide(this.rules, rule).effect !== rule.effect && !(rule.effect === 'allow' && this.neverAlone(rule.action)));
  }
}
