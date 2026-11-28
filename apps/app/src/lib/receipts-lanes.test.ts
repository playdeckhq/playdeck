// Run with: npx tsx --test src/lib/receipts-lanes.test.ts (the app has no test runner of its own).
import assert from "node:assert/strict";
import { test } from "node:test";

import { callDoor, wordsFor, type CallReceipt } from "./receipts";

const call = (overrides: Partial<CallReceipt> = {}): CallReceipt => ({
  hash: "a".repeat(64),
  previous: "0".repeat(64),
  at: "2026-11-22T10:00:00.000Z",
  anchor: null,
  kind: "call",
  allowed: true,
  reason: null,
  agent: null,
  lane: null,
  peer: null,
  person: null,
  ...overrides,
});
const BADGE = { badge: "JyP9YKdMU6vqcwZE7jxPm", owner_account: "3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s" };
const PERSON = {
  owner: "0x1111111111111111111111111111111111111111",
  key: "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
  chain: "eip155:56",
  ledger: "0x00000000000000000000000000000000000000aa",
  rests_on: null,
};

test("each door a call was let in by has its own words", () => {
  assert.deepEqual(wordsFor(call({ lane: "verified", agent: BADGE })), { what: "Let agent JyP9…jxPm reach your replica", why: "Rule: verified owner on Concordium", group: "rule" });
  assert.deepEqual(wordsFor(call({ lane: "peer", peer: "0b7a3c6e-2d5f-4f7a-9c1e-6b1d2e3f4a5b" })), { what: "Let a known agent reach your replica", why: "Rule: a token you issued", group: "rule" });
  assert.deepEqual(wordsFor(call({ lane: "public" })), { what: "Answered a caller that showed no proof", why: "Rule: your door asks for none", group: "rule" });
  assert.equal(wordsFor(call({ lane: "agent-id", person: PERSON })).why, "Rule: Agent ID holders, read from BNB Chain");
});

test("only a call the gate named no door for is said to have gone through unchecked", () => {
  assert.deepEqual(wordsFor(call({ lane: null })), { what: "Let a call through unchecked", why: "Concordium was unreachable", group: "rule" });
  for (const lane of ["public", "peer", "agent-id", "verified", "something new"]) {
    assert.notEqual(wordsFor(call({ lane })).why, "Concordium was unreachable");
  }
});

test("a receipt that does not say its door is not guessed at", () => {
  const { lane: _absent, ...older } = call();
  assert.deepEqual(wordsFor(older), { what: "Let a call through", why: "The record does not say by which door", group: "rule" });
  assert.deepEqual(wordsFor(call({ lane: "something new" })), { what: "Let a call through", why: "The record does not say by which door", group: "rule" });
  // A line from before there were lanes still names its agent, and that is enough to know its door.
  assert.equal(wordsFor({ ...older, agent: BADGE }).why, "Rule: verified owner on Concordium");
});

test("the shield's door is the badge door and no other", () => {
  assert.equal(callDoor(call({ lane: "verified", agent: BADGE })), "verified");
  assert.equal(callDoor(call({ lane: "agent-id", person: PERSON })), "agent-id");
  assert.equal(callDoor(call({ lane: "peer" })), "peer");
  assert.equal(callDoor(call({ lane: "public" })), "public");
  assert.equal(callDoor(call({ lane: null })), "unchecked");
  assert.equal(callDoor(call({ lane: "something new" })), "unknown");
  // Named "verified" by the gate but with no agent to show: not given the shield on a word alone.
  assert.equal(callDoor(call({ lane: "verified" })), "unknown");
});

test("a refusal keeps its own words whatever door it was at", () => {
  assert.deepEqual(wordsFor(call({ allowed: false, reason: "bad_peer_token", lane: "peer" })), { what: "Refused a caller with a token nobody holds", why: "Token not issued, or taken back", group: "refused" });
  assert.deepEqual(wordsFor(call({ allowed: false, reason: "rate_limited", lane: "public" })), { what: "Refused an agent that called too often", why: "Too many requests", group: "refused" });
});
