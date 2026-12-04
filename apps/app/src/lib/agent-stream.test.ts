import assert from "node:assert/strict";
import test from "node:test";

import { framesOf } from "./agent-stream";

const frame = (event: object) => `data: ${JSON.stringify(event)}\n\n`;

test("whole frames become events in order, and nothing is left over", () => {
  const read = framesOf(frame({ type: "tool_call_start", id: "c1", name: "run_command" }) + frame({ type: "text", delta: "Done." }));
  assert.deepEqual(read.events, [
    { type: "tool_call_start", id: "c1", name: "run_command" },
    { type: "text", delta: "Done." },
  ]);
  assert.equal(read.rest, "");
});

test("a frame cut in two by the network is held back until its other half arrives", () => {
  const whole = frame({ type: "text", delta: "two\n\nparagraphs" });
  const first = framesOf(whole.slice(0, 20));
  assert.deepEqual(first.events, []);
  const second = framesOf(first.rest + whole.slice(20));
  assert.deepEqual(second.events, [{ type: "text", delta: "two\n\nparagraphs" }]);
  assert.equal(second.rest, "");
});

test("a frame that is not JSON, or has no type, is skipped and the ones after it still arrive", () => {
  const read = framesOf("data: not json\n\n" + ": keep-alive\n\n" + frame({ note: "no type" }) + frame({ type: "done", reply: "ok" }));
  assert.deepEqual(read.events, [{ type: "done", reply: "ok" }]);
});
