// Run with: npx tsx --test src/lib/owner-words.test.ts (the app has no test runner of its own).
import assert from "node:assert/strict";
import { test } from "node:test";

import { TEST_IDENTITY_NOTE, isTestNetwork, verifiedOwnerLabel, verifiedOwnerMeaning, verifiedOwnerPublicLabel } from "./owner-words";

test("on the test network the pill and its sentence both say so, and neither claims a real person", () => {
  for (const network of [undefined, null, "", "testnet"]) {
    assert.equal(isTestNetwork(network), true);
    assert.equal(verifiedOwnerLabel(network), "Verified owner, test network");
    assert.match(verifiedOwnerMeaning(network), /test network/);
    assert.match(verifiedOwnerMeaning(network), /test identity/);
    assert.doesNotMatch(verifiedOwnerMeaning(network), /real person|KYC/i);
  }
  assert.match(TEST_IDENTITY_NOTE, /test identity/);
});

test("on the main network the pill is the two words alone", () => {
  assert.equal(isTestNetwork("mainnet"), false);
  assert.equal(verifiedOwnerLabel("mainnet"), "Verified owner");
  assert.doesNotMatch(verifiedOwnerMeaning("mainnet"), /test/);
});

test("the public card's pill names who did the check, and the test network when it is one", () => {
  assert.equal(verifiedOwnerPublicLabel(), "Verified owner on Concordium, test network");
  assert.equal(verifiedOwnerPublicLabel("testnet"), "Verified owner on Concordium, test network");
  assert.equal(verifiedOwnerPublicLabel("mainnet"), "Verified owner on Concordium");
});
