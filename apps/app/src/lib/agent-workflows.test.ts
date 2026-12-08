import assert from "node:assert/strict";
import test from "node:test";

import {
  STATUS_WORDS,
  daysWords,
  heldWords,
  isUnderWay,
  latestRuns,
  readWorkflow,
  readWorkflowList,
  triggerWords,
  workflowActions,
  zoneWords,
  type Workflow,
  type WorkflowRun,
} from "./agent-workflows";

// Newer ICU data puts a narrow no-break space before AM and PM; the words are what these tests are about.
function plain(text: string): string {
  return text.replace(/ /g, " ");
}

const WINTER = Date.parse("2026-12-08T03:30:00Z");
const SUMMER = Date.parse("2026-07-08T03:30:00Z");

function workflow(fields: Partial<Workflow> = {}): Workflow {
  return {
    id: "wf_0123456789abcdef",
    name: "Daily plan note",
    steps: ["Read today's calendar", "Write /workspace/plans/<date>.md with the plan"],
    trigger: { kind: "manual" },
    status: "live",
    version: 1,
    versions: [],
    webhook_url: null,
    last_test: null,
    runs: [],
    next_run_at: null,
    created_at: WINTER,
    updated_at: WINTER,
    ...fields,
  };
}

// ── Trigger sentences ──

test("a schedule on weekdays names its days, its time and its own zone", () => {
  const trigger = { kind: "schedule", time: "09:00", days: [1, 2, 3, 4, 5], zone: "Asia/Kolkata" } as const;
  assert.equal(plain(triggerWords({ ...trigger, days: [...trigger.days] }, WINTER, "en-IN")), "Weekdays at 9:00 am IST");
  // A locale with no short name for the zone says its offset instead, which is still the truth.
  assert.equal(plain(triggerWords({ ...trigger, days: [...trigger.days] }, WINTER, "en-US")), "Weekdays at 9:00 AM GMT+5:30");
});

test("a schedule on every day, on one day, on a weekend and on a few days", () => {
  const at = (days: number[], time = "18:30") => plain(triggerWords({ kind: "schedule", time, days, zone: "UTC" }, WINTER, "en-GB"));
  assert.equal(at([1, 2, 3, 4, 5, 6, 7]), "Every day at 18:30 UTC");
  assert.equal(at([3]), "Wednesdays at 18:30 UTC");
  assert.equal(at([6, 7]), "Weekends at 18:30 UTC");
  assert.equal(at([5, 1, 3]), "Mon, Wed and Fri at 18:30 UTC");
  assert.equal(at([1, 2]), "Mon and Tue at 18:30 UTC");
});

test("days are read sorted and once each, and none at all is every day", () => {
  assert.equal(daysWords([5, 4, 3, 2, 1, 1]), "Weekdays");
  assert.equal(daysWords([]), "Every day");
});

test("a schedule's zone name follows summer time on the day it is read for", () => {
  const trigger = { kind: "schedule" as const, time: "07:15", days: [1], zone: "Europe/London" };
  assert.equal(plain(triggerWords(trigger, WINTER, "en-GB")), "Mondays at 7:15 GMT");
  assert.equal(plain(triggerWords(trigger, SUMMER, "en-GB")), "Mondays at 7:15 BST");
});

test("a zone the browser does not know is shown by its name", () => {
  assert.equal(zoneWords("Not/AZone", WINTER, "en-GB"), "Not/AZone");
});

test("mail, web link and hand triggers in plain words", () => {
  assert.equal(triggerWords({ kind: "mail", from: ["boss@example.com"] }), "When mail comes from boss@example.com");
  assert.equal(triggerWords({ kind: "mail", from: ["a@x.io", "b@y.io"] }), "When mail comes from a@x.io or b@y.io");
  assert.equal(triggerWords({ kind: "mail", from: ["a@x.io", "b@y.io", "c@z.io"] }), "When mail comes from a@x.io or 2 other senders");
  assert.equal(triggerWords({ kind: "webhook" }), "When the private link is called");
  assert.equal(triggerWords({ kind: "manual" }), "By hand");
});

// ── Status and actions ──

test("every status has its label", () => {
  assert.deepEqual(
    Object.fromEntries(Object.entries(STATUS_WORDS).map(([status, { words }]) => [status, words])),
    { draft: "Draft", testing: "Testing…", live: "Live", paused: "Paused", failed_test: "Test failed" },
  );
  assert.match(STATUS_WORDS.live.pill, /pd-pill--ok/);
  assert.match(STATUS_WORDS.failed_test.pill, /pd-pill--stop/);
});

test("only a live workflow runs by hand or pauses, only a paused one resumes, and a test waits for the last", () => {
  assert.deepEqual(workflowActions("live"), { test: true, run: true, pause: true, resume: false });
  assert.deepEqual(workflowActions("paused"), { test: true, run: false, pause: false, resume: true });
  assert.deepEqual(workflowActions("testing"), { test: false, run: false, pause: false, resume: false });
  assert.deepEqual(workflowActions("failed_test"), { test: true, run: false, pause: false, resume: false });
  assert.deepEqual(workflowActions("draft"), { test: true, run: false, pause: false, resume: false });
});

test("a held send names what it was and to whom", () => {
  assert.equal(heldWords({ tool: "send_agent_mail", summary: "To a@b.c: Daily plan" }), "Held back: mail to a@b.c — Daily plan");
  assert.equal(heldWords({ tool: "post_tweet", summary: "Shipping today" }), "Held back: a post on X — Shipping today");
  assert.equal(heldWords({ tool: "pay_someone", summary: "" }), "Held back: a send");
});

test("a workflow is under way while it tests or one of its runs is running", () => {
  const run = (outcome: WorkflowRun["outcome"]): WorkflowRun => ({ run_id: "run_1", at: WINTER, trigger: "manual", conversation_id: "c", outcome, summary: "" });
  assert.equal(isUnderWay(workflow({ status: "testing" })), true);
  assert.equal(isUnderWay(workflow({ runs: [run("running")] })), true);
  assert.equal(isUnderWay(workflow({ runs: [run("done")] })), false);
});

test("runs are shown newest first", () => {
  const runs: WorkflowRun[] = [1, 3, 2].map((at) => ({ run_id: `run_${at}`, at, trigger: "schedule", conversation_id: "c", outcome: "done", summary: "" }));
  assert.deepEqual(latestRuns(runs, 2).map((run) => run.run_id), ["run_3", "run_2"]);
});

// ── Reading the API's answer ──

test("a workflow from the API is read whole, and one without a known trigger or status is left out", () => {
  const good = {
    ...workflow({ trigger: { kind: "webhook" }, webhook_url: "https://agents.example/w/alex/hook" }),
    last_test: { run_id: "run_t", at: WINTER, outcome: "passed", conversation_id: "c", held: [{ tool: "send_agent_mail", summary: "To a@b.c: Hi" }], summary: "ok" },
  };
  const { list, dropped } = readWorkflowList({
    workflows: [good, { ...good, id: "wf_2", status: "exploded" }, { ...good, id: "wf_3", trigger: { kind: "carrier pigeon" } }],
    limit: 20,
  });
  assert.equal(dropped, 2);
  assert.equal(list.limit, 20);
  assert.equal(list.workflows[0].webhook_url, "https://agents.example/w/alex/hook");
  assert.equal(list.workflows[0].last_test?.held[0].summary, "To a@b.c: Hi");
  assert.equal(readWorkflow({ id: "wf_4" }), null);
  assert.throws(() => readWorkflowList({ items: [] }));
});
