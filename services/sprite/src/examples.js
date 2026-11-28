import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agent } from './agent.js';
import { callConnector, listConnectors } from './gateway.js';
import { DEFAULT_HOURS, checkHours } from './meet.js';
import { zoneOf } from './when.js';

const FOLDER = fileURLToPath(new URL('./examples/', import.meta.url));
// A file name without .json: lower-case letters, digits and dashes, as it shows in /e/<slug>.
const SLUG = /^[a-z0-9-]{1,40}$/;
// The colours the pages have a tint for.
const COLOURS = new Set(['blue', 'green', 'amber', 'pink', 'violet', 'teal']);
// A skill word: lower-case letters, digits and dashes, short enough for a tag on a card.
const TAG = /^[a-z0-9-]{2,24}$/;
// As long as a fact the owner adds from their page may be.
const FACT_CHARS = 160;
// An example answers, takes notes and settles times for a meeting, and nothing else. The server's limits on strangers
// bound how often; a daily cap on answers would only hold them for an owner who never comes. Nobody comes to say yes to
// a meeting either, so it takes the few a day its rule allows. Its door for times is not on the web (see server.js):
// only the replica that hosts it asks, when its own owner does.
const RULES = [
  { action: 'answer', effect: 'allow' }, { action: 'note.leave', effect: 'allow', perDay: 30 },
  { action: 'meeting.answer', effect: 'allow', perDay: 200 }, { action: 'meeting.set', effect: 'allow', perDay: 20 },
  { action: '*', effect: 'deny' },
];
// Every example says what it is, whatever its file says, so it never passes for a real person when asked.
const MADE_UP = { subject: 'owner', relation: 'is', object: 'a made-up person: this replica is an example, to show how a replica answers' };
// What an example takes from the replica that hosts it: the model its owner chose. Nothing else of theirs.
const BORROWED = ['model', 'modelConnector', 'listEffort'];

// Each run of spaces becomes one, as the graph keeps them.
const plain = (value) => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const factKey = (f) => [f.subject, f.relation, f.object].map(plain).join('\n');

// Our own files, so a fault stops the start where it is plain to see.
function problemWith({ slug, name, about, role, colour, tags, example, facts, timeZone, hours }) {
  if (!SLUG.test(slug)) return 'the file name is not a slug';
  if (example !== true) return 'it must say "example": true';
  if (![name, about, role].every((v) => typeof v === 'string' && v.trim())) return 'name, about and role are needed';
  if (!COLOURS.has(colour)) return `the colour is one of ${[...COLOURS].join(', ')}`;
  if (!Array.isArray(tags) || tags.length !== 3 || !tags.every((tag) => TAG.test(tag))) return 'tags are three short lower-case words';
  const isFact = (f) => f?.subject === 'owner' && [f.relation, f.object].every((v) => typeof v === 'string' && v.trim() && v.length <= FACT_CHARS);
  if (!Array.isArray(facts) || !facts.length || !facts.every(isFact)) return 'facts are { "subject": "owner", "relation", "object" }';
  if (timeZone !== undefined && zoneOf(timeZone) !== timeZone) return 'the time zone is one like Europe/Berlin';
  try {
    if (hours !== undefined) checkHours(hours);
  } catch (error) {
    return `its hours: ${error.message}`;
  }
  return null;
}

function readPeople(folder) {
  return readdirSync(folder).filter((file) => file.endsWith('.json')).sort().map((file) => {
    let person;
    try {
      person = { ...JSON.parse(readFileSync(join(folder, file), 'utf8')), slug: file.slice(0, -'.json'.length) };
    } catch (error) {
      throw new Error(`examples/${file} is not JSON: ${error.message}`, { cause: error });
    }
    const problem = problemWith(person);
    if (problem) throw new Error(`examples/${file}: ${problem}`);
    return person;
  });
}

// Makes an example's replica match its file. Each part is written only when it differs, so starting again writes
// nothing, and a fact taken out of the file leaves the replica too.
function seed(agent, person) {
  const { door, about, timeZone, meetHours } = agent.config.get();
  // Its made-up week: when it takes meetings, on its own clock.
  const week = { timeZone: person.timeZone ?? 'UTC', meetHours: checkHours(person.hours ?? DEFAULT_HOURS) };
  const isSame = door === true && about === person.about && timeZone === week.timeZone && JSON.stringify(meetHours) === JSON.stringify(week.meetHours);
  if (!isSame) agent.config.set({ door: true, about: person.about, ...week });
  if (JSON.stringify(agent.gate.rules) !== JSON.stringify(RULES)) agent.gate.setRules(RULES);
  matchFacts(agent.open, [MADE_UP, ...person.facts]);
  agent.owner.nameExample(person.name);
}

function matchFacts(graph, facts) {
  const wanted = new Set(facts.map(factKey));
  graph.facts.filter((f) => !wanted.has(factKey(f))).forEach((f) => graph.forget(f.id));
  const have = new Set(graph.facts.map(factKey));
  facts.filter((f) => !have.has(factKey(f))).forEach(({ subject, relation, object }) => graph.learn({ subject, relation, object, source: 'owner' }));
}

// Made-up people, each with a replica of its own under <dir>/examples/<slug>. None is started: no timers, no awake
// hold, no watching. They answer when someone writes, and that is all they do.
export class Examples {
  #people = new Map();
  #agents = new Map();

  // `settings` gives the hosting replica's settings. It is read when an example answers and never here, so the host
  // may be made after its examples.
  constructor({ dir, list = listConnectors, call = callConnector, now = () => new Date(), settings = () => ({}) }) {
    this.settings = settings;
    for (const person of readPeople(FOLDER)) {
      const home = join(dir, 'examples', person.slug);
      mkdirSync(home, { recursive: true, mode: 0o700 });
      const agent = new Agent({ dir: home, list, call, now });
      seed(agent, person);
      this.#people.set(person.slug, person);
      this.#agents.set(person.slug, agent);
    }
  }

  has(slug) {
    return this.#agents.has(slug);
  }

  get(slug) {
    const agent = this.#agents.get(slug) ?? null;
    if (agent) this.#follow(agent);
    return agent;
  }

  list() {
    return [...this.#people.values()].map(({ slug, name, about, role, colour, tags }) => ({ slug, name, about, role, colour, tags, example: true, knows: this.#agents.get(slug).open.facts.length }));
  }

  // An example answers with the model the host's owner chose, and follows when they choose another.
  #follow(agent) {
    const host = this.settings();
    const mine = agent.config.get();
    const changes = Object.fromEntries(BORROWED.filter((name) => Object.hasOwn(host, name) && host[name] !== mine[name]).map((name) => [name, host[name]]));
    if (Object.keys(changes).length) agent.config.set(changes);
  }
}
