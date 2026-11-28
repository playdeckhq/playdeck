import { randomUUID } from 'node:crypto';

// Where a fact came from. Only the owner's own words and choices count as known; what was read on a profile of theirs is
// here only because they ticked it. What an outsider says is kept apart
// and never recalled unless asked for, so nobody can teach the replica something by telling it.
const KNOWN = new Set(['owner', 'approval', 'decline', 'profile']);
const SOURCES = new Set([...KNOWN, 'outsider']);

const name = (text) => String(text ?? '').trim().replace(/\s+/g, ' ');
const key = (text) => name(text).toLowerCase();

export class Graph {
  constructor(log, { now = () => new Date() } = {}) {
    this.log = log;
    this.now = now;
  }

  get facts() {
    return this.log.records;
  }

  // `only` marks a relation that holds one value at a time (a home town, a preferred hour): the older value goes.
  learn({ subject, relation, object, source, from = null, only = false }) {
    const fact = { subject: name(subject), relation: name(relation), object: name(object) };
    if (!fact.subject || !fact.relation || !fact.object) throw new Error('a fact needs a subject, a relation and an object');
    if (!SOURCES.has(source)) throw new Error(`unknown source: ${source}`);
    const known = KNOWN.has(source);
    const same = this.facts.find((f) => KNOWN.has(f.source) === known && this.#sameLink(f, fact) && key(f.object) === key(fact.object));
    const at = this.now().toISOString();
    const kept = this.facts.filter((f) => f !== same && !(only && KNOWN.has(f.source) === known && this.#sameLink(f, fact)));
    const saved = same ? { ...same, times: same.times + 1, last: at } : { id: randomUUID(), ...fact, source, ...(from && { from }), times: 1, at, last: at };
    if (!same && kept.length === this.facts.length) this.log.append(saved);
    else this.log.rewrite([...kept, saved]);
    return saved;
  }

  #sameLink(a, b) {
    return key(a.subject) === key(b.subject) && key(a.relation) === key(b.relation);
  }

  forget(id) {
    const kept = this.facts.filter((f) => f.id !== id);
    if (kept.length === this.facts.length) return false;
    this.log.rewrite(kept);
    return true;
  }

  // Facts within `depth` links of an entity, nearest first.
  about(entity, { depth = 2, outsiders = false } = {}) {
    const usable = this.facts.filter((f) => outsiders || KNOWN.has(f.source));
    const reached = new Set([key(entity)]);
    const found = [];
    for (let step = 0; step < depth; step += 1) {
      const ring = usable.filter((f) => !found.includes(f) && (reached.has(key(f.subject)) || reached.has(key(f.object))));
      if (!ring.length) break;
      found.push(...ring);
      ring.forEach((f) => reached.add(key(f.subject)).add(key(f.object)));
    }
    return found;
  }
}
