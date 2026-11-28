// Run with: npx tsx --test src/lib/receipts-words.test.ts (the app has no test runner of its own).
import assert from "node:assert/strict";
import { test } from "node:test";

import { wordsFor, type OwnReceipt } from "./receipts";

const own = (overrides: Partial<OwnReceipt> = {}): OwnReceipt => ({
  hash: "a".repeat(64),
  previous: "0".repeat(64),
  at: "2026-11-23T20:54:00.000Z",
  anchor: null,
  kind: "action",
  decided_by: "rule",
  outcome: "done",
  what: "Answered a public question",
  detail: null,
  app: null,
  payment: null,
  ...overrides,
});

const BADGE = "JyP9Yd94NWugtwMiURXqT";
const ACCOUNT = "3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s";
const DIGEST = "sha-256=:cKwws4VKuSrbyNQHeS39Y+85P0aXxYMlqa/eSWmZsiY=:";
const THEIRS = "5f3a".repeat(16);
// An exchange over A2A as services/api/agent/a2a_open.py records it.
const A2A = own({
  what: `Answered the agent with badge ${BADGE} over A2A`,
  detail: `verified lane · owner ${ACCOUNT} · request ${DIGEST} · What do you do? · their receipt ${THEIRS}`,
});

test("a caller with a badge is named the way its call is, by the two ends of the badge", () => {
  assert.equal(wordsFor(A2A).what, "Answered agent JyP9…RXqT over A2A");
  assert.equal(wordsFor(own({ what: `Did not answer the agent with badge ${BADGE} over A2A` })).what, "Did not answer agent JyP9…RXqT over A2A");
  // Any other identifier in a title is cut the same way; a title with none is left as written.
  assert.equal(wordsFor(own({ what: `Paid ${ACCOUNT}` })).what, "Paid 3fNm…Ua9s");
  assert.equal(wordsFor(own({ what: "Let anyone ask your persona" })).what, "Let anyone ask your persona");
});

test("a receipt written with no title is called by what kind of receipt it is", () => {
  assert.equal(wordsFor(own({ what: "" })).what, "Acted for you");
  assert.equal(wordsFor(own({ what: "  ", kind: "decision", decided_by: "you" })).what, "Answered an approval");
  assert.equal(wordsFor(own({ what: "", kind: "permission", decided_by: "you" })).what, "Changed an app's access");
});

test("the rule keeps its accounts and digests on the receipts page, and leaves them out on a card", () => {
  const full = wordsFor(A2A).why;
  assert.match(full, new RegExp(`owner ${ACCOUNT}`));
  assert.match(full, /request sha-256=/);
  assert.equal(wordsFor(A2A, { brief: true }).why, "Rule: verified lane · What do you do?");
  // A rule with nothing left once the identifiers are out says only that a rule decided it.
  assert.equal(wordsFor(own({ detail: `owner ${ACCOUNT}` }), { brief: true }).why, "By rule");
  // What the owner did has no identifiers to leave out.
  const yours = own({ decided_by: "you", detail: "did this in the app", outcome: "failed" });
  assert.equal(wordsFor(yours, { brief: true }).why, "You did this in the app, and it failed");
  assert.equal(wordsFor(yours).why, "You did this in the app, and it failed");
});
