// Run with: npx tsx --test src/lib/agent-browser.test.ts (the app has no test runner of its own).
import assert from "node:assert/strict";
import { test } from "node:test";

import { OTHER_SITE_WORDS, SIGN_IN_WORDS, isLiveViewLink } from "./agent-browser";

test("the sign-in promise says only what the browser checks", () => {
  // The browser refuses password boxes and boxes marked for a one-time code; an unmarked code box is not caught.
  assert.match(SIGN_IN_WORDS, /password boxes/);
  assert.match(SIGN_IN_WORDS, /marks for a one-time code/);
  assert.doesNotMatch(SIGN_IN_WORDS, /never types/i);
  // Its reading skips the editing boxes it can find, not every kind, so it promises no more and says what to do.
  assert.doesNotMatch(SIGN_IN_WORDS, /never what is typed/i);
  assert.match(SIGN_IN_WORDS, /can miss some/);
  assert.match(SIGN_IN_WORDS, /Clear anything private/);
});

test("the owner is told an open to another site waits for them after a live view", () => {
  assert.match(OTHER_SITE_WORDS, /^After you get a live view, your agent asks you before it opens a page on another site/);
});

test("the owner's words name no vendor, model or tool", () => {
  for (const words of [SIGN_IN_WORDS, OTHER_SITE_WORDS]) {
    assert.doesNotMatch(words, /claude|anthropic|ai-generated|zynd|cloudflare|\bfly\b|phala|puppeteer|playwright|persona/i);
  }
});

test("only an https link on the live view's own host is a live-view link", () => {
  assert.equal(isLiveViewLink("https://live.browser.run/ui/view?mode=tab&jwt=abc"), true);
  for (const link of [
    "http://live.browser.run/ui/view",
    "https://live.browser.run.evil.example/ui",
    "https://user:pw@live.browser.run/ui",
    "https://evil.example/ui",
    "not a link",
  ]) {
    assert.equal(isLiveViewLink(link), false, link);
  }
});
