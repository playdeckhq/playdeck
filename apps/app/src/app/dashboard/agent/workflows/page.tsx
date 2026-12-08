"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Bot, ChevronDown } from "@/components/ui/icons";

import { AgentPreview } from "@/components/agent/AgentPreview";
import { WaitLine } from "@/components/ui/DotGrid";
import { useDashboard } from "@/contexts/DashboardContext";
import { getAgent, type AgentOverview } from "@/lib/agent-console";
import { localZoneName, momentWords } from "@/lib/agent-schedules";
import {
  RUN_OUTCOME_WORDS,
  RUN_TRIGGER_WORDS,
  STATUS_WORDS,
  TEST_OUTCOME_WORDS,
  deleteWorkflow,
  getWorkflows,
  heldWords,
  isUnderWay,
  latestRuns,
  pauseWorkflow,
  resumeWorkflow,
  runWorkflow,
  testWorkflow,
  triggerWords,
  workflowActions,
  zoneDay,
  type Tone,
  type Workflow,
  type WorkflowList,
} from "@/lib/agent-workflows";
import { CHAIN_UI } from "@/lib/chainUi";
import { messageOf } from "@/lib/concordium";
import { AgentFrame, LoadFailed, Seal, SwitchedOff } from "../AgentFrame";

const TITLE = "Workflows";
const INTRO =
  "Jobs your agent learned from you. Do a job once in the chat and say “save this as a workflow”: your agent writes " +
  "down the steps, tests them with every send held back, and goes live when the test passes.";

// While a test or a run is under way, the list is asked for again this often, so its end shows without a reload.
const UNDER_WAY_EVERY_MS = 5_000;
// The newest runs a workflow shows; the agent keeps its last twenty.
const RUNS_SHOWN = 5;
// How long "Copied" stays on the button.
const COPIED_MS = 2_000;

/** /dashboard/agent/workflows: the owner's workflows, each opened in place with its steps, tests, runs and versions. */
export default function WorkflowsRoute() {
  if (!CHAIN_UI) return <SwitchedOff title={TITLE} />;
  return <WorkflowsPage />;
}

interface PageData {
  overview: AgentOverview;
  /** "none" when there is no live agent to ask; "missing" when this API has no workflows yet. */
  list: WorkflowList | "none" | "missing";
}

/** The agent first, then its workflows, asked about only for a live agent, as the Schedules page does. */
async function loadPage(): Promise<PageData> {
  const overview = await getAgent();
  const { agent } = overview;
  const live = overview.configured && overview.level !== "off" && agent !== null && agent.state !== "creating";
  if (!live) return { overview, list: "none" };
  return { overview, list: (await getWorkflows()) ?? "missing" };
}

function WorkflowsPage() {
  const { user } = useDashboard();
  const userId = user?.id;

  const [data, setData] = useState<PageData | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Each load is a turn; a turn is settled once its answer, or its failure, is in.
  const [turn, setTurn] = useState(0);
  const [settledTurn, setSettledTurn] = useState(-1);
  // A quiet read: the same load, without the page counting as loading, so no button turns off for it.
  const [quietRead, setQuietRead] = useState(0);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    loadPage()
      .then((loaded) => {
        if (cancelled) return;
        setData(loaded);
        setLoadError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        console.error("Loading your agent's workflows failed", cause);
        setLoadError(messageOf(cause));
      })
      .finally(() => {
        if (!cancelled) setSettledTurn(turn);
      });
    return () => {
      cancelled = true;
    };
  }, [userId, turn, quietRead]);

  const reload = useCallback(() => setTurn((current) => current + 1), []);
  const loading = settledTurn !== turn;

  // A test or run under way ends on the agent's side; the list is read again until nothing is. `data` is an input so
  // that each answer that still shows one under way sets the next read.
  const isSettling = data !== null && typeof data.list === "object" && data.list.workflows.some(isUnderWay);
  useEffect(() => {
    if (!isSettling || loading) return;
    const timer = window.setTimeout(() => setQuietRead((current) => current + 1), UNDER_WAY_EVERY_MS);
    return () => window.clearTimeout(timer);
  }, [isSettling, loading, data]);

  return (
    <AgentFrame title={TITLE} intro={INTRO}>
      {loadError && <LoadFailed message={loadError} busy={loading} onRetry={reload} />}
      {data === null ? (
        !loadError && <WaitLine className="agt-quiet" label="Loading" />
      ) : (
        <div className="agt-body">
          <PageBody data={data} loading={loading} onChanged={reload} />
        </div>
      )}
    </AgentFrame>
  );
}

function PageBody({ data, loading, onChanged }: { data: PageData; loading: boolean; onChanged: () => void }) {
  const { overview, list } = data;
  const { agent } = overview;
  if (!overview.configured) {
    return <p className="sm-none">Agents with their own computer are not switched on here yet.</p>;
  }
  if (overview.level === "off") {
    return <p className="sm-none">Your agent is switched off on Concordium, so it runs no workflows. That is for good.</p>;
  }
  if (agent === null) {
    return <AgentPreview level={overview.level} />;
  }
  if (list === "none") {
    return (
      <Seal
        icon={<Bot size={16} />}
        title={agent.name}
        line="Setting up your agent has not finished, so it cannot learn workflows yet."
        aside={
          <Link className="pd-btn pd-btn--primary" href="/dashboard/agent">
            Finish setting up
          </Link>
        }
      />
    );
  }
  if (list === "missing") {
    return <p className="sm-none">Workflows are not available yet.</p>;
  }
  const verified = overview.level === "verified" || overview.level === "facts";
  const canStart = verified && !agent.stopped;
  return (
    <>
      {agent.stopped && (
        <p className="agt-quiet">
          Your agent is stopped, so no workflow runs.{" "}
          <Link className="text-link" href="/dashboard/agent">
            Resume it
          </Link>{" "}
          first.
        </p>
      )}
      {!verified && (
        <p className="agt-quiet">
          Workflows need a verified owner.{" "}
          <Link className="text-link" href="/dashboard/settings/identity">
            Verify as the owner
          </Link>{" "}
          to test one or to have one run.
        </p>
      )}
      <FlowList list={list} canStart={canStart} loading={loading} onChanged={onChanged} />
    </>
  );
}

function FlowList({ list, canStart, loading, onChanged }: { list: WorkflowList; canStart: boolean; loading: boolean; onChanged: () => void }) {
  const [openId, setOpenId] = useState<string | null>(null);
  const { workflows, limit } = list;
  const zone = localZoneName();
  return (
    <section className="you-sec">
      <div>
        <h2 className="you-h">Your workflows</h2>
        <p className="you-sub">
          {workflows.length} of {limit}. Each run is a chat of its own: find it under Chat history on Today, and on the
          Desktop while it runs. Times are shown in your local time{zone ? ` (${zone})` : ""}.
        </p>
      </div>
      {workflows.length === 0 ? (
        <p className="sm-none">
          No workflows yet. Do a job with your agent in the chat, then say &ldquo;save this as a workflow&rdquo; and
          say when it should run again.
        </p>
      ) : (
        <ul className="agt-list wf-list">
          {workflows.map((workflow) => (
            <FlowItem
              key={workflow.id}
              workflow={workflow}
              isOpen={openId === workflow.id}
              onToggle={() => setOpenId((current) => (current === workflow.id ? null : workflow.id))}
              canStart={canStart}
              loading={loading}
              onChanged={onChanged}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

interface FlowItemProps {
  workflow: Workflow;
  isOpen: boolean;
  onToggle: () => void;
  canStart: boolean;
  loading: boolean;
  onChanged: () => void;
}

function FlowItem({ workflow, isOpen, onToggle, canStart, loading, onChanged }: FlowItemProps) {
  const status = STATUS_WORDS[workflow.status];
  const detailId = `workflow-${workflow.id}`;
  return (
    <li className="wf-item" data-open={isOpen ? "yes" : "no"}>
      <button type="button" className="agt-row wf-row" aria-expanded={isOpen} aria-controls={detailId} onClick={onToggle}>
        <span className="agt-row-text">
          <b dir="auto">{workflow.name}</b>
          <span className="sm-meta">
            <span>{triggerWords(workflow.trigger, zoneDay(workflow))}</span>
            {workflow.status === "live" && workflow.next_run_at !== null && <span>Next {momentWords(workflow.next_run_at)}</span>}
          </span>
        </span>
        <span className={status.pill}>{status.words}</span>
        <ChevronDown className="wf-chevron" size={16} aria-hidden />
      </button>
      {isOpen && (
        <div id={detailId} className="wf-detail">
          <FlowDetail workflow={workflow} canStart={canStart} loading={loading} onChanged={onChanged} />
        </div>
      )}
    </li>
  );
}

function ToneDot({ tone }: { tone: Tone }) {
  return <span className="wf-dot" data-tone={tone} aria-hidden="true" />;
}

type Action = "test" | "run" | "pause" | "resume" | "delete";

const CALLS: Record<Action, (id: string) => Promise<unknown>> = {
  test: testWorkflow,
  run: runWorkflow,
  pause: pauseWorkflow,
  resume: resumeWorkflow,
  delete: deleteWorkflow,
};

const DONE_WORDS: Record<Action, string> = {
  test: "A test run started. Every send in it is held back.",
  run: "Started. It runs as a chat of its own; watch it on the Desktop.",
  pause: "Paused. It will not run until you resume it.",
  resume: "Live again. It runs on its trigger from now on.",
  delete: "Deleted.",
};

const FAILED_WORDS: Record<Action, string> = {
  test: "The test did not start.",
  run: "It did not start.",
  pause: "It was not paused.",
  resume: "It was not resumed.",
  delete: "Nothing was deleted.",
};

function FlowDetail({ workflow, canStart, loading, onChanged }: { workflow: Workflow; canStart: boolean; loading: boolean; onChanged: () => void }) {
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [isConfirming, setConfirming] = useState(false);

  const can = workflowActions(workflow.status);
  const isOff = busy !== null || loading;

  async function act(action: Action) {
    if (isOff) return;
    setBusy(action);
    setError(null);
    setDone(null);
    try {
      await CALLS[action](workflow.id);
      setDone(DONE_WORDS[action]);
    } catch (cause) {
      console.error(`Workflow action ${action} failed`, cause);
      setError(`${FAILED_WORDS[action]} ${messageOf(cause)}`);
    } finally {
      setBusy(null);
      setConfirming(false);
      onChanged();
    }
  }

  return (
    <>
      <div className="wf-part">
        <h3 className="wf-h">Steps</h3>
        <ol className="wf-steps">
          {workflow.steps.map((step, index) => (
            <li key={index} dir="auto">
              {step}
            </li>
          ))}
        </ol>
      </div>

      {workflow.trigger.kind === "webhook" && <PrivateLink url={workflow.webhook_url} />}

      <LastTest workflow={workflow} />
      <LastRuns workflow={workflow} />
      <Versions workflow={workflow} />

      {isConfirming ? (
        <div className="wf-confirm" role="group" aria-label="Delete this workflow">
          <p>
            Delete &ldquo;{workflow.name}&rdquo;? Its runs and earlier versions go with it, and it never runs again.
          </p>
          <div className="agt-actions">
            <button type="button" className="pd-btn you-btn-danger" disabled={isOff} onClick={() => void act("delete")}>
              {busy === "delete" ? "Deleting…" : "Delete"}
            </button>
            <button type="button" className="pd-btn" disabled={busy !== null} onClick={() => setConfirming(false)}>
              Keep it
            </button>
          </div>
        </div>
      ) : (
        <div className="agt-actions wf-actions">
          {can.test && (
            <button type="button" className="pd-btn" disabled={isOff || !canStart} onClick={() => void act("test")}>
              {busy === "test" ? "Starting…" : "Test again"}
            </button>
          )}
          {can.run && (
            <button type="button" className="pd-btn pd-btn--primary" disabled={isOff || !canStart} onClick={() => void act("run")}>
              {busy === "run" ? "Starting…" : "Run now"}
            </button>
          )}
          {can.pause && (
            <button type="button" className="pd-btn" disabled={isOff} onClick={() => void act("pause")}>
              {busy === "pause" ? "Pausing…" : "Pause"}
            </button>
          )}
          {can.resume && (
            <button type="button" className="pd-btn" disabled={isOff} onClick={() => void act("resume")}>
              {busy === "resume" ? "Resuming…" : "Resume"}
            </button>
          )}
          <button
            type="button"
            className="pd-btn you-btn-danger wf-delete"
            disabled={isOff}
            onClick={() => {
              setDone(null);
              setConfirming(true);
            }}
          >
            Delete
          </button>
        </div>
      )}
      {error && (
        <p className="sm-error" role="alert">
          {error}
        </p>
      )}
      {done && (
        <p className="you-line you-line--ok" role="status">
          {done}
        </p>
      )}
    </>
  );
}

/** The web link that starts a workflow. It is a secret: whoever has it can start the workflow. */
function PrivateLink({ url }: { url: string | null }) {
  const [copied, setCopied] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function copy(link: string) {
    setProblem(null);
    try {
      await navigator.clipboard.writeText(link);
    } catch (cause) {
      // Logged without the link: it is a secret.
      console.error("Copying the private link failed", cause);
      setProblem("That did not copy. Select the link and copy it by hand.");
      return;
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), COPIED_MS);
  }

  return (
    <div className="wf-part">
      <h3 className="wf-h">Private link</h3>
      {url === null ? (
        <p className="wf-quiet">The link is being made. It shows here once the workflow is saved.</p>
      ) : (
        <>
          <div className="agt-secret">
            <code>{url}</code>
            <button type="button" className="pd-btn" onClick={() => void copy(url)}>
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          <p className="wf-quiet">
            A POST to this link starts the workflow, with what was sent as its input. Anyone who has the link can start
            it, so keep it where only you and the service that calls it can see it.
          </p>
        </>
      )}
      {problem && (
        <p className="sm-error" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}

function LastTest({ workflow }: { workflow: Workflow }) {
  const test = workflow.last_test;
  return (
    <div className="wf-part">
      <h3 className="wf-h">Last test</h3>
      {test === null ? (
        <p className="wf-quiet">{workflow.status === "testing" ? "A test run is starting." : "It has not been tested yet."}</p>
      ) : (
        <>
          <p className="wf-line">
            <ToneDot tone={TEST_OUTCOME_WORDS[test.outcome].tone} />
            <span>
              {TEST_OUTCOME_WORDS[test.outcome].words}, {momentWords(test.at)}
            </span>
          </p>
          {test.summary && (
            <p className="wf-summary" dir="auto">
              {test.summary}
            </p>
          )}
          {test.held.length > 0 ? (
            <ul className="wf-held">
              {test.held.map((held, index) => (
                <li key={index} dir="auto">
                  {heldWords(held)}
                </li>
              ))}
            </ul>
          ) : (
            test.outcome !== "running" && <p className="wf-quiet">Nothing had to be held back.</p>
          )}
        </>
      )}
    </div>
  );
}

function LastRuns({ workflow }: { workflow: Workflow }) {
  const runs = latestRuns(workflow.runs, RUNS_SHOWN);
  return (
    <div className="wf-part">
      <h3 className="wf-h">Last runs</h3>
      {runs.length === 0 ? (
        <p className="wf-quiet">It has not run yet.</p>
      ) : (
        <ul className="wf-runs">
          {runs.map((run) => (
            <li key={run.run_id || run.at}>
              <p className="wf-line">
                <ToneDot tone={RUN_OUTCOME_WORDS[run.outcome].tone} />
                <span>
                  {RUN_OUTCOME_WORDS[run.outcome].words}, {RUN_TRIGGER_WORDS[run.trigger].toLowerCase()}, {momentWords(run.at)}
                </span>
              </p>
              {run.summary && (
                <p className="wf-summary" dir="auto">
                  {run.summary}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Versions({ workflow }: { workflow: Workflow }) {
  const earlier = [...workflow.versions].sort((a, b) => b.version - a.version);
  return (
    <div className="wf-part">
      <h3 className="wf-h">Versions</h3>
      <ul className="wf-versions">
        <li>
          <b>Version {workflow.version}</b>
          <span>The one in use{workflow.updated_at > 0 ? `, saved ${momentWords(workflow.updated_at)}` : ""}.</span>
        </li>
        {earlier.map((version) => (
          <li key={version.version}>
            <b>Version {version.version}</b>
            <span dir="auto">
              {version.name}. {triggerWords(version.trigger, version.saved_at)}. {version.steps.length}{" "}
              {version.steps.length === 1 ? "step" : "steps"}. Saved {momentWords(version.saved_at)}.
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
