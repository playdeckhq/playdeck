import type { AgentBody, WorkflowOutcome, WorkflowRefusal, WorkflowRunOutcome } from "./body";
import { bodyOf, entryFor, type Handler, type RouteContext } from "./handlers";
import { field, json, notFound, readJsonObject, refuse } from "./http";
import { logError } from "./log";
import {
  HOOK_ID_PATTERN,
  MAX_CONVERSATION_ID_CHARS,
  MAX_HELD,
  MAX_HELD_SUMMARY_CHARS,
  MAX_HELD_TOOL_CHARS,
  MAX_SUMMARY_CHARS,
  MAX_WEBHOOK_BYTES,
  MAX_WORKFLOWS,
  RUN_ID_PATTERN,
  WORKFLOW_ID_PATTERN,
  cutText,
  type HeldSend,
  type RunReport,
  type Workflow,
  type WorkflowTrigger,
} from "./workflows";

/*
 * The owner's workflows (spec "Workflows and live view", section 2), for the API's brain tools and owner routes, and
 * the public webhook door. Every one goes to the agent's body, which judges the workflow (src/workflows.ts), keeps it
 * and fires it. Answers use snake_case and are built field by field: nothing the body holds leaves unless listed here.
 * The private link (webhook_url) is in these internal answers only, which reach the owner and never a public page.
 */

/* Steps are up to 20 x 500 characters, which in UTF-8 can pass the 16 KiB the other internal routes read. */
const MAX_WORKFLOW_BODY_BYTES = 64 * 1024;

/** The directory row for a workflow route: unknown names are a 404, a half-made agent has no workflows yet. */
async function liveEntry(context: RouteContext): Promise<{ readonly name: string } | Response> {
  const entry = await entryFor(context);
  if (entry === null) return notFound();
  if (entry.state === "creating") return refuse(409, "not_ready");
  // A row marked off still goes to the body: it lists what is left, and refuses a new workflow with 410.
  return { name: entry.name };
}

/** The workflow id in the path, or a 400 for anything newWorkflowId never writes. */
function workflowId(context: RouteContext): string | Response {
  const id = context.params["id"];
  return id !== undefined && WORKFLOW_ID_PATTERN.test(id) ? id : refuse(400, "workflow_id_invalid");
}

function httpsOrigin(request: Request): string | null {
  const url = new URL(request.url);
  return url.protocol === "https:" ? url.origin : null;
}

function triggerAnswer(trigger: WorkflowTrigger): Record<string, unknown> {
  switch (trigger.kind) {
    case "manual":
    case "webhook":
      return { kind: trigger.kind };
    case "schedule":
      return { kind: "schedule", time: trigger.time, days: [...trigger.days], zone: trigger.zone };
    case "mail":
      return { kind: "mail", from: [...trigger.from] };
  }
}

function heldAnswer(held: readonly HeldSend[]): Record<string, unknown>[] {
  return held.map((each) => ({ tool: each.tool, summary: each.summary }));
}

/** One workflow as the spec's object (section 1). Versions and runs newest first. */
export function workflowAnswer(workflow: Workflow, agent: string, origin: string | null): Record<string, unknown> {
  const { lastTest } = workflow;
  return {
    id: workflow.id,
    name: workflow.name,
    steps: [...workflow.steps],
    trigger: triggerAnswer(workflow.trigger),
    status: workflow.status,
    version: workflow.version,
    versions: [...workflow.versions].reverse().map((version) => ({
      version: version.version,
      name: version.name,
      steps: [...version.steps],
      trigger: triggerAnswer(version.trigger),
      saved_at: version.savedAt,
    })),
    webhook_url: workflow.hookId !== null && origin !== null ? `${origin}/w/${agent}/${workflow.hookId}` : null,
    last_test:
      lastTest === null
        ? null
        : {
            run_id: lastTest.runId,
            at: lastTest.at,
            outcome: lastTest.outcome,
            conversation_id: lastTest.conversationId,
            held: heldAnswer(lastTest.held),
            summary: lastTest.summary,
          },
    runs: [...workflow.runs].reverse().map((run) => ({
      run_id: run.runId,
      at: run.at,
      trigger: run.trigger,
      conversation_id: run.conversationId,
      outcome: run.outcome,
      summary: run.summary,
    })),
    next_run_at: workflow.nextRunAt,
    created_at: workflow.createdAt,
    updated_at: workflow.updatedAt,
  };
}

function workflowRefusal(reason: WorkflowRefusal): Response {
  switch (reason) {
    case "missing":
      return refuse(409, "not_ready");
    case "off":
      return refuse(410, "off");
    case "stopped":
      return refuse(423, "stopped");
    case "level":
      return refuse(403, "level");
    case "name_invalid":
    case "steps_invalid":
    case "trigger_invalid":
    case "zone_invalid":
    case "nothing_to_change":
      return refuse(400, reason);
    case "limit":
      return refuse(409, "workflow_limit");
    // 409, never 404: the API reads any 404 from the body as "no such agent".
    case "workflow_not_found":
    case "not_live":
    case "not_paused":
    case "testing":
    case "run_not_found":
      return refuse(409, reason);
  }
}

function answer(status: number, outcome: WorkflowOutcome, agent: string, context: RouteContext): Response {
  if (!outcome.ok) return workflowRefusal(outcome.reason);
  return json(status, workflowAnswer(outcome.workflow, agent, httpsOrigin(context.request)));
}

/**
 * Calls the body for a change that starts a test or arms a job, either of which can fail on the scheduler. An error is
 * a 503; what was written before it stays, and the owner's list shows it as it is.
 */
async function callBody<T>(
  context: RouteContext,
  name: string,
  what: string,
  call: (body: DurableObjectStub<AgentBody>) => Promise<T>,
): Promise<T | Response> {
  try {
    return await call(await bodyOf(context.env, name));
  } catch (error) {
    // The error never carries the workflow's steps or a run's input: the body keeps them out of its messages.
    logError("workflow_call_failed", error, { name, what });
    return refuse(503, "workflow_unavailable");
  }
}

export const createWorkflow: Handler = async (context) => {
  const entry = await liveEntry(context);
  if (entry instanceof Response) return entry;
  const parsed = await readJsonObject(context.request, MAX_WORKFLOW_BODY_BYTES);
  if (!parsed.ok) return parsed.response;
  const request = { name: field(parsed.value, "name"), steps: field(parsed.value, "steps"), trigger: field(parsed.value, "trigger") };
  const outcome = await callBody<WorkflowOutcome>(context, entry.name, "create", (body) => body.createOwnerWorkflow(request, context.now));
  return outcome instanceof Response ? outcome : answer(201, outcome, entry.name, context);
};

export const listWorkflows: Handler = async (context) => {
  const entry = await liveEntry(context);
  if (entry instanceof Response) return entry;
  const outcome = await (await bodyOf(context.env, entry.name)).ownerWorkflows();
  if (!outcome.ok) return refuse(409, "not_ready");
  const origin = httpsOrigin(context.request);
  return json(200, { workflows: outcome.workflows.map((workflow) => workflowAnswer(workflow, entry.name, origin)), limit: MAX_WORKFLOWS });
};

export const getWorkflow: Handler = async (context) => {
  const entry = await liveEntry(context);
  if (entry instanceof Response) return entry;
  const id = workflowId(context);
  if (id instanceof Response) return id;
  return answer(200, await (await bodyOf(context.env, entry.name)).ownerWorkflow(id), entry.name, context);
};

export const updateWorkflow: Handler = async (context) => {
  const entry = await liveEntry(context);
  if (entry instanceof Response) return entry;
  const id = workflowId(context);
  if (id instanceof Response) return id;
  const parsed = await readJsonObject(context.request, MAX_WORKFLOW_BODY_BYTES);
  if (!parsed.ok) return parsed.response;
  const request = { name: field(parsed.value, "name"), steps: field(parsed.value, "steps"), trigger: field(parsed.value, "trigger") };
  const outcome = await callBody<WorkflowOutcome>(context, entry.name, "update", (body) => body.updateOwnerWorkflow(id, request, context.now));
  return outcome instanceof Response ? outcome : answer(200, outcome, entry.name, context);
};

/** A workflow that is not there answers 200 with removed false, so a delete sent twice is safe. */
export const deleteWorkflow: Handler = async (context) => {
  const entry = await liveEntry(context);
  if (entry instanceof Response) return entry;
  const id = workflowId(context);
  if (id instanceof Response) return id;
  const outcome = await (await bodyOf(context.env, entry.name)).deleteOwnerWorkflow(id);
  if (!outcome.ok) return refuse(409, "not_ready");
  return json(200, { id, removed: outcome.removed });
};

export const testWorkflow: Handler = async (context) => {
  const entry = await liveEntry(context);
  if (entry instanceof Response) return entry;
  const id = workflowId(context);
  if (id instanceof Response) return id;
  const outcome = await callBody<WorkflowOutcome>(context, entry.name, "test", (body) => body.testOwnerWorkflow(id, context.now));
  return outcome instanceof Response ? outcome : answer(200, outcome, entry.name, context);
};

export const runWorkflow: Handler = async (context) => {
  const entry = await liveEntry(context);
  if (entry instanceof Response) return entry;
  const id = workflowId(context);
  if (id instanceof Response) return id;
  const outcome = await callBody<WorkflowRunOutcome>(context, entry.name, "run", (body) => body.runOwnerWorkflowNow(id, context.now));
  if (outcome instanceof Response) return outcome;
  return outcome.ok ? json(200, { run_id: outcome.runId }) : workflowRefusal(outcome.reason);
};

export const pauseWorkflow: Handler = async (context) => {
  const entry = await liveEntry(context);
  if (entry instanceof Response) return entry;
  const id = workflowId(context);
  if (id instanceof Response) return id;
  const outcome = await callBody<WorkflowOutcome>(context, entry.name, "pause", (body) => body.pauseOwnerWorkflow(id, context.now));
  return outcome instanceof Response ? outcome : answer(200, outcome, entry.name, context);
};

export const resumeWorkflow: Handler = async (context) => {
  const entry = await liveEntry(context);
  if (entry instanceof Response) return entry;
  const id = workflowId(context);
  if (id instanceof Response) return id;
  const outcome = await callBody<WorkflowOutcome>(context, entry.name, "resume", (body) => body.resumeOwnerWorkflow(id, context.now));
  return outcome instanceof Response ? outcome : answer(200, outcome, entry.name, context);
};

// ---- The brain's report on a run ----

type ReportParse = { readonly ok: true; readonly report: RunReport } | { readonly ok: false; readonly error: string };

function parseHeld(value: unknown): readonly HeldSend[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_HELD) return null;
  const held: HeldSend[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) return null;
    const tool = field(item, "tool");
    const summary = field(item, "summary");
    if (typeof tool !== "string" || typeof summary !== "string") return null;
    held.push({ tool: cutText(tool.trim(), MAX_HELD_TOOL_CHARS), summary: cutText(summary.trim(), MAX_HELD_SUMMARY_CHARS) });
  }
  return held;
}

/** The report's fields. Long text is cut rather than refused: it is the brain's own words about a run already done. */
function parseReport(body: object): ReportParse {
  const outcome = field(body, "outcome");
  if (outcome !== "done" && outcome !== "failed" && outcome !== "passed") return { ok: false, error: "outcome_invalid" };
  const rawSummary = field(body, "summary") ?? "";
  if (typeof rawSummary !== "string") return { ok: false, error: "summary_invalid" };
  const held = parseHeld(field(body, "held"));
  if (held === null) return { ok: false, error: "held_invalid" };
  const conversationId = field(body, "conversation_id") ?? null;
  if (conversationId !== null && (typeof conversationId !== "string" || conversationId === "" || conversationId.length > MAX_CONVERSATION_ID_CHARS)) {
    return { ok: false, error: "conversation_id_invalid" };
  }
  return { ok: true, report: { outcome, summary: cutText(rawSummary.trim(), MAX_SUMMARY_CHARS), held, conversationId } };
}

export const reportWorkflowRun: Handler = async (context) => {
  const entry = await liveEntry(context);
  if (entry instanceof Response) return entry;
  const id = workflowId(context);
  if (id instanceof Response) return id;
  const runId = context.params["run_id"];
  if (runId === undefined || !RUN_ID_PATTERN.test(runId)) return refuse(400, "run_id_invalid");
  const parsed = await readJsonObject(context.request, MAX_WORKFLOW_BODY_BYTES);
  if (!parsed.ok) return parsed.response;
  const report = parseReport(parsed.value);
  if (!report.ok) return refuse(400, report.error);
  const outcome = await callBody<WorkflowOutcome>(context, entry.name, "report", (body) => body.reportOwnerWorkflowRun(id, runId, report.report, context.now));
  return outcome instanceof Response ? outcome : answer(200, outcome, entry.name, context);
};

// ---- The public webhook door ----

/** The request's body as text, or null once it passes `maxBytes` (declared or read). Reads no more than that. */
async function readCapped(request: Request, maxBytes: number): Promise<string | null> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > maxBytes) return null;
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel("body too large");
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/**
 * POST /w/:name/:hook_id. Anyone may call it; only the owner was shown the link. The size is judged first, the same
 * for every address. Then an unknown or malformed name, a half-made or switched-off agent, a hook id that is malformed
 * or unknown, a workflow that is not live, and an agent below a verified owner all get the same empty 404, so the door
 * never says which part was wrong. Past MAX_OUTSIDE_RUNS_PER_DAY a live hook answers 429. The hook id is never logged.
 */
export const workflowWebhook: Handler = async (context) => {
  const text = await readCapped(context.request, MAX_WEBHOOK_BYTES);
  if (text === null) return refuse(413, "body_too_large");
  const hookId = context.params["hook_id"];
  if (hookId === undefined || !HOOK_ID_PATTERN.test(hookId)) return notFound();
  const entry = await entryFor(context);
  if (entry === null || entry.state !== "active") return notFound();
  let outcome;
  try {
    outcome = await (await bodyOf(context.env, entry.name)).ownerWorkflowWebhook(hookId, text, context.now);
  } catch (error) {
    logError("workflow_webhook_failed", error, { name: entry.name });
    return refuse(503, "unavailable");
  }
  if (!outcome.ok) return outcome.reason === "cap" ? refuse(429, "rate_limited") : notFound();
  return json(202, { run_id: outcome.runId });
};
