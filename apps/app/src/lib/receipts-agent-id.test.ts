// Run with: npx tsx --test src/lib/receipts-agent-id.test.ts (the app has no test runner of its own).
import assert from "node:assert/strict";
import { test } from "node:test";

import { wordsFor, type CallReceipt } from "./receipts";

const call = (overrides: Partial<CallReceipt> = {}): CallReceipt => ({
  hash: "a".repeat(64),
  previous: "0".repeat(64),
  at: "2026-11-22T10:00:00.000Z",
  anchor: null,
  kind: "call",
  allowed: true,
  reason: null,
  agent: null,
  person: {
    owner: "0x1111111111111111111111111111111111111111",
    key: "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
    chain: "eip155:56",
    ledger: "0x00000000000000000000000000000000000000aa",
    rests_on: "Agent ID (one per user, non-transferable), read from BNB Chain",
  },
  ...overrides,
});

test("a call let in on the Agent ID lane says who vouched, and never that it went through unchecked", () => {
  assert.deepEqual(wordsFor(call()), {
    what: "Let an agent of Agent ID holder 0x1111…1111 reach your replica",
    why: "Rule: Agent ID holders, read from BNB Chain",
    group: "rule",
  });
});

test("a persona with a price turned the caller away, and the line does not say it was asked to pay", () => {
  assert.deepEqual(wordsFor(call({ allowed: false, reason: "payment_required" })), {
    what: "Turned away an agent of Agent ID holder 0x1111…1111",
    why: "Paid calls need a badge on Concordium",
    group: "refused",
  });
});

test("a key nobody stands behind is a refusal with its own words", () => {
  assert.deepEqual(wordsFor(call({ allowed: false, reason: "agent_id_not_bound", person: null })), {
    what: "Refused a signed request with no badge",
    why: "No Agent ID holder stands behind its key",
    group: "refused",
  });
});
