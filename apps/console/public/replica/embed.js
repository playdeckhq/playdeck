// Stands in for the replica's server. The page beside this file is the replica's real front end with Alex, a made-up
// person, and what an owner's pages ask their own machine is answered in the page by app/demo.js. What is left is the
// model: on the replica it answers through /demo/* and the example replicas' /e/<slug>/ask. This site has no machine
// behind it, so those questions get the answers the live demo's model gave to the same words (recorded.js), and any
// other question is told where the model does answer. Nothing is made up here in the model's name.
import { ANSWERS, ASKED, EXAMPLES, LIVE_DEMO } from './recorded.js';

// Long enough for the page's "thinking" dots to be seen, as with the real model.
const THINK_MS = 900;
// The address of an example replica's door: /e/<slug>/ask, the slug in lower-case letters, digits and dashes.
const EXAMPLE_ASK = /^\/e\/([a-z0-9-]{1,40})\/ask$/;
// What the owner writes to have a fact kept: "Remember that Mira likes short replies".
const REMEMBER = /^remember\b/;
// The replica's tour keeps this once it was shown, so it does not start by itself again (app/tour.js).
const TOUR_SEEN = 'demo-tour-seen';

// "What do you know about me?" and "what do you know about me" are one question.
const keyOf = (text) => String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
function quoted(list) {
  const marked = list.map((text) => `“${text}”`);
  return marked.length > 1 ? `${marked.slice(0, -1).join(', ')} or ${marked.at(-1)}` : marked[0];
}
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// A question this page has no recorded answer for, where a line in the model's place would mislead.
class NotRecorded extends Error {}

const ELSEWHERE = 'The live demo answers anything.';
const tryThese = (kind) => `This page replays answers recorded from the live demo. Try ${quoted(ASKED[kind])}. ${ELSEWHERE}`;

function chat({ text }) {
  const recorded = ANSWERS.chat[keyOf(text)];
  if (recorded) return recorded;
  if (REMEMBER.test(keyOf(text))) return { reply: 'I keep new facts only where the model runs. Tell me this on the live demo and it shows up under Memory.' };
  return { reply: tryThese('chat') };
}

const visitor = ({ text }) => ANSWERS.visitor[keyOf(text)] ?? { reply: tryThese('visitor') };

// Each past self answers from what it knew at its save point, so an answer to other words cannot stand in.
function dinner({ question }) {
  const recorded = ANSWERS.dinner[keyOf(question)];
  if (!recorded) throw new NotRecorded(`Only ${quoted(ASKED.dinner)} were recorded for this page. ${ELSEWHERE}`);
  // "Today" is the day the page is open, not the day of the recording.
  return { selves: recorded.selves.map((self) => (self.id === 'today' ? { ...self, at: new Date().toISOString() } : self)) };
}

function example(slug, { text }) {
  const recorded = ANSWERS.replicas[slug]?.[keyOf(text)];
  return recorded ?? { thread: 'recorded', state: 'done', messages: [{ from: 'them', text }, { from: 'replica', text: tryThese('replicas') }] };
}

// What the model would be asked at this address, answered from the recording. Null for any other address.
function answerTo(pathname) {
  if (pathname === '/examples') return () => EXAMPLES;
  if (pathname === '/demo/chat') return chat;
  if (pathname === '/demo/visitor') return visitor;
  if (pathname === '/demo/dinner') return dinner;
  // Asked after the owner changes a draft, to learn how they write. The page puts "Nothing learned from your change:"
  // before these words.
  if (pathname === '/demo/learn') return () => { throw new NotRecorded('this page replays recorded answers, and the live demo learns from what you change'); };
  const [, slug] = EXAMPLE_ASK.exec(pathname) ?? [];
  return slug ? (body) => example(slug, body) : null;
}

const toSite = globalThis.fetch;
globalThis.fetch = async (path, options) => {
  const { pathname, origin } = new URL(path, location.href);
  const answer = origin === location.origin ? answerTo(pathname) : null;
  if (answer === null) return toSite(path, options);
  // The list of examples is no question to the model, so it does not wait.
  if (pathname !== '/examples') await pause(THINK_MS);
  try {
    return Response.json(answer(options?.body ? JSON.parse(options.body) : {}));
  } catch (error) {
    if (!(error instanceof NotRecorded)) throw error;
    return Response.json({ error: error.message }, { status: 400 });
  }
};

document.getElementById('live').href = LIVE_DEMO;

// In a frame on the home page the tour would dim the pages before anyone has seen them. "Take the tour" starts it.
try {
  if (!localStorage.getItem(TOUR_SEEN)) localStorage.setItem(TOUR_SEEN, new Date().toISOString());
} catch (error) {
  console.warn(`The tour's mark could not be kept, so it starts by itself: ${error.message}`);
}
