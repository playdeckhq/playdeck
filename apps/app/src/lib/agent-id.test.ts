// Run with: npx tsx --test src/lib/agent-id.test.ts (the app has no test runner of its own).
import assert from "node:assert/strict";
import { test } from "node:test";

import { agentIdCaller, type AgentIdPerson } from "./agent-id";

const HOLDER = "0x1111111111111111111111111111111111111111";
const LEDGER = "0x00000000000000000000000000000000000000Aa";
const person = (overrides: Partial<AgentIdPerson> = {}): AgentIdPerson => ({
  owner: HOLDER,
  key: "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
  chain: "eip155:56",
  ledger: LEDGER,
  rests_on: "Agent ID (one per user, non-transferable), read from BNB Chain",
  ...overrides,
});

test("a caller on BNB Chain is named by who vouches, with the ledger on that chain's explorer", () => {
  assert.deepEqual(agentIdCaller(person()), {
    label: "Verified person (Agent ID)",
    whose: "Agent ID holder 0x1111…1111",
    holder: "0x1111…1111",
    chainName: "BNB Chain",
    rule: "Agent ID holders, read from BNB Chain",
    known: true,
    ledgerUrl: "https://bscscan.com/address/0x00000000000000000000000000000000000000aa",
    explorerName: "BscScan",
  });
});

test("the test network's stand-in is never called an Agent ID holder or a verified person", () => {
  const caller = agentIdCaller(person({ chain: "eip155:97" }));
  assert.equal(caller.label, "Test stand-in for Agent ID");
  assert.equal(caller.known, true);
  assert.equal(caller.whose, "test stand-in holder 0x1111…1111");
  assert.equal(caller.chainName, "BNB Chain test network");
  assert.equal(caller.ledgerUrl, "https://testnet.bscscan.com/address/0x00000000000000000000000000000000000000aa");
  assert.doesNotMatch(`${caller.label} ${caller.whose} ${caller.rule}`, /verified|Agent ID holder/i);
});

test("the only verified said is the pill of the Agent ID lane on BNB Chain, never a verified owner", () => {
  for (const chain of ["eip155:56", "eip155:97", "eip155:1"]) {
    const caller = agentIdCaller(person({ chain }));
    const said = `${caller.label} ${caller.whose} ${caller.rule}`;
    assert.doesNotMatch(said, /verified owner|KYC|Concordium/i);
    assert.doesNotMatch(`${caller.whose} ${caller.rule}`, /verified/i);
    assert.equal(/verified/i.test(caller.label), chain === "eip155:56");
  }
  assert.equal(agentIdCaller(person()).label, "Verified person (Agent ID)");
});

test("a chain or a ledger this app does not know gets no link", () => {
  assert.deepEqual(agentIdCaller(person({ chain: "eip155:1" })), {
    label: "Key holder on another chain",
    whose: "key holder 0x1111…1111",
    holder: "0x1111…1111",
    chainName: "eip155:1",
    rule: "a ledger this app does not know",
    known: false,
    ledgerUrl: null,
    explorerName: null,
  });
  assert.equal(agentIdCaller(person({ ledger: "../x?y" })).ledgerUrl, null);
});
