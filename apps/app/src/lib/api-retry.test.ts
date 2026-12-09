import assert from "node:assert/strict";
import { test } from "node:test";

import { getTwice } from "./api";

const noWait = async () => {};

function answers(...steps: Array<number | "offline">) {
  const calls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    calls.push(url);
    const step = steps.shift();
    if (step === "offline") throw new TypeError("Failed to fetch");
    return new Response("{}", { status: step });
  }) as typeof fetch;
  return calls;
}

test("a GET that never reached the server is asked once more", async () => {
  const calls = answers("offline", 200);
  const answer = await getTwice("https://api.example/x", new Headers(), noWait);
  assert.equal(answer.status, 200);
  assert.equal(calls.length, 2);
});

test("a GET that found the server starting up (503) is asked once more", async () => {
  const calls = answers(503, 200);
  assert.equal((await getTwice("https://api.example/x", new Headers(), noWait)).status, 200);
  assert.equal(calls.length, 2);
});

test("a GET that got an answer is not asked again", async () => {
  const calls = answers(404);
  assert.equal((await getTwice("https://api.example/x", new Headers(), noWait)).status, 404);
  assert.equal(calls.length, 1);
});

test("two failures in a row still say the server could not be reached", async () => {
  answers("offline", "offline");
  await assert.rejects(getTwice("https://api.example/x", new Headers(), noWait), /could not be reached/);
});
