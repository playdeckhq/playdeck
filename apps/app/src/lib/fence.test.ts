import assert from "node:assert/strict";
import { test } from "node:test";

import { readFence } from "./fence";

test("a markdown fence reads as a document headed Markdown", () => {
  assert.deepEqual(readFence("md", null, "# Today's Plan\n\n- one"), {
    kind: "doc-markdown",
    label: "Markdown",
    fileName: null,
  });
  assert.equal(readFence("markdown", undefined, "x").kind, "doc-markdown");
});

test("a file name in the fence heads the block", () => {
  assert.deepEqual(readFence("notes.md", null, "# Notes"), { kind: "doc-markdown", label: "notes.md", fileName: "notes.md" });
  assert.deepEqual(readFence("md:plan.md", null, "x"), { kind: "doc-markdown", label: "plan.md", fileName: "plan.md" });
  assert.deepEqual(readFence("md", 'title="today.md"', "x"), { kind: "doc-markdown", label: "today.md", fileName: "today.md" });
  assert.deepEqual(readFence("py", "scripts/run.py", "print(1)"), { kind: "code", label: "scripts/run.py", fileName: "scripts/run.py" });
  assert.deepEqual(readFence("app.config.ts", null, "export {}"), { kind: "code", label: "app.config.ts", fileName: "app.config.ts" });
});

test("a text fence is a document, and markdown when it carries markdown", () => {
  assert.equal(readFence("text", null, "Dear Sam,\nThanks for the call.").kind, "doc-text");
  assert.equal(readFence("text", null, "Dear Sam,\nThanks for the call.").label, "Text");
  assert.equal(readFence("txt", null, "Plan\n- buy milk\n- call Sam").kind, "doc-markdown");
  assert.equal(readFence("text", null, "We need **three** seats").kind, "doc-markdown");
});

test("code keeps its language, in words where known", () => {
  assert.deepEqual(readFence("ts", null, "const a = 1"), { kind: "code", label: "TypeScript", fileName: null });
  assert.equal(readFence("bash", null, "ls").label, "Shell");
  assert.equal(readFence("JSON", null, "{}").label, "JSON");
  assert.equal(readFence("elixir", null, "IO.puts 1").label, "elixir");
  assert.deepEqual(readFence(null, null, "plain"), { kind: "code", label: "", fileName: null });
});

test("an unlabelled note with a heading and list items reads as a document, comments and code do not", () => {
  const plan = "# Today's Plan — Tue Dec 8\n\n- Join the standup at 12:00 PM\n- Before noon: gather your talking points";
  assert.deepEqual(readFence(null, null, plan), { kind: "doc-markdown", label: "Markdown", fileName: null });
  assert.equal(readFence("", null, plan).kind, "doc-markdown");
  assert.equal(readFence(null, null, "# install deps\n- not a list\n$ npm install").kind, "code");
  assert.equal(readFence(null, null, "# set up\nimport os\n- x").kind, "code");
  assert.equal(readFence(null, null, "# only a heading\nsome words").kind, "code");
});
