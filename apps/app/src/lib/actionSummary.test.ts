import assert from "node:assert/strict";
import { test } from "node:test";

import { splitActionSummary } from "./actionSummary";

test("a saved reply loses its summary tags and keeps the lines as a status list", () => {
  const saved = "Done. I proposed the call.\n\n<action_summary>\n📅 Meeting proposed to Alex Morgan\n⏳ Awaiting Alex Morgan's confirmation\n⚠️ Calendar not connected\n</action_summary>";
  const { text, summary } = splitActionSummary(saved);
  assert.equal(text, "Done. I proposed the call.");
  assert.deepEqual(summary, [
    { status: "none", label: "Meeting proposed to Alex Morgan", icon: "📅" },
    { status: "waiting", label: "Awaiting Alex Morgan's confirmation", icon: "⏳" },
    { status: "error", label: "Calendar not connected", icon: "⚠" },
  ]);
});

test("a line with no mark is kept whole as done", () => {
  assert.deepEqual(splitActionSummary("Hi <action_summary>Sent the note</action_summary>").summary, [
    { status: "done", label: "Sent the note" },
  ]);
});

test("a reply with no summary is left as it is", () => {
  assert.deepEqual(splitActionSummary("Plain answer."), { text: "Plain answer.", summary: [] });
});
