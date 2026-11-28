// Run with: npx tsx --test src/lib/explorer.test.ts (the app has no test runner of its own).
import assert from "node:assert/strict";
import { test } from "node:test";

import { explorerAccount, explorerContract, explorerRegisteredData, explorerTransaction } from "./explorer";

const ACCOUNT = "3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s";
const ANCHOR = "49c28a4aa84bc0e0d6f1384cb699db21050c3aeafd1e069ebb2d54eb788939a6";

test("the four kinds of link go to the one explorer, on testnet", () => {
  assert.equal(explorerAccount(ACCOUNT), `https://ccdexplorer.io/testnet/account/${ACCOUNT}`);
  assert.equal(explorerTransaction(ANCHOR), `https://ccdexplorer.io/testnet/transaction/${ANCHOR}`);
  assert.equal(explorerContract(12802), "https://ccdexplorer.io/testnet/instance/12802/0");
  assert.equal(explorerContract(12801, 3), "https://ccdexplorer.io/testnet/instance/12801/3");
  assert.equal(explorerRegisteredData(ANCHOR), `https://ccdexplorer.io/testnet/transaction/${ANCHOR}`);
});

test("a value cannot leave the path it is put in", () => {
  assert.equal(explorerTransaction("../x?y"), "https://ccdexplorer.io/testnet/transaction/..%2Fx%3Fy");
});
