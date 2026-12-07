import assert from "node:assert/strict";
import { test } from "node:test";

import { whenOf } from "./when";

const NOW = new Date(2026, 11, 7, 18, 0);

test("a time from today is shown as a 24-hour clock", () => {
  const morning = new Date(2026, 11, 7, 9, 14).toISOString();
  const evening = new Date(2026, 11, 7, 17, 5).toISOString();
  // Two digits, a separator, two digits: the separator is the reader's locale's (":" or ".").
  assert.match(whenOf(morning, NOW) ?? "", /^09\D14$/);
  assert.match(whenOf(evening, NOW) ?? "", /^17\D05$/);
});

test("a time from another day is shown as its date, not its clock", () => {
  const yesterday = whenOf(new Date(2026, 11, 6, 9, 14).toISOString(), NOW) ?? "";
  assert.ok(yesterday.includes("6"), yesterday);
  assert.ok(!yesterday.includes("14"), yesterday);
});

test("nothing is shown for a missing or unreadable time", () => {
  assert.equal(whenOf(null, NOW), null);
  assert.equal(whenOf(undefined, NOW), null);
  assert.equal(whenOf("", NOW), null);
  assert.equal(whenOf("not a time", NOW), null);
});
