"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { Bot } from "@/components/ui/icons";

import { AgentPreview } from "@/components/agent/AgentPreview";
import { AgentFigure } from "@/components/ui/AgentFigure";
import { WaitLine } from "@/components/ui/DotGrid";
import { useDashboard } from "@/contexts/DashboardContext";
import {
  NAME_MAX,
  NAME_MIN,
  clockWords,
  createAgent,
  durationWords,
  getAgent,
  levelWords,
  nameProblem,
  nextAllowanceAt,
  resumeAgent,
  stopAgent,
  type AgentOverview,
  type AgentSummary,
  type CapUsage,
} from "@/lib/agent-console";
import { CHAIN_UI } from "@/lib/chainUi";
import { messageOf } from "@/lib/concordium";
import { AgentFrame, LoadFailed, Seal, SwitchedOff } from "./AgentFrame";

const TITLE = "Your agent";
const INTRO = "Your agent has its own computer, where it runs commands for you. You can stop it at any time.";

/** /dashboard/agent: choose the agent's name, see it, and stop or resume it. */
export default function AgentRoute() {
  if (!CHAIN_UI) return <SwitchedOff title={TITLE} />;
  return <AgentOverviewPage />;
}

function AgentOverviewPage() {
  const { user } = useDashboard();
  const userId = user?.id;

  const [overview, setOverview] = useState<AgentOverview | null>(null);
  // When the last answer landed: today's allowance renews at the next UTC midnight after it.
  const [loadedAt, setLoadedAt] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Each load is a turn; a turn is settled once its answer, or its failure, is in.
  const [turn, setTurn] = useState(0);
  const [settledTurn, setSettledTurn] = useState(-1);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    getAgent()
      .then((loaded) => {
        if (cancelled) return;
        setOverview(loaded);
        setLoadedAt(Date.now());
        setLoadError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        console.error("Loading your agent failed", cause);
        setLoadError(messageOf(cause));
      })
      .finally(() => {
        if (!cancelled) setSettledTurn(turn);
      });
    return () => {
      cancelled = true;
    };
  }, [userId, turn]);

  const reload = useCallback(() => setTurn((current) => current + 1), []);
  const loading = settledTurn !== turn;

  return (
    <AgentFrame title={TITLE} intro={INTRO}>
      {loadError && <LoadFailed message={loadError} busy={loading} onRetry={reload} />}
      {overview === null ? (
        !loadError && <WaitLine className="agt-quiet" label="Loading" />
      ) : (
        <div className="agt-body">
          <OverviewBody overview={overview} loadedAt={loadedAt} loading={loading} onChanged={reload} />
        </div>
      )}
    </AgentFrame>
  );
}

interface BodyProps {
  overview: AgentOverview;
  loadedAt: number;
  /** A load is on its way: what is shown may be about to change, so nothing can be pressed. */
  loading: boolean;
  onChanged: () => void;
}

/**
 * The states, in the order they win: not switched on here, switched off, no agent (the preview of its parts until the
 * owner is verified, then the name form), being set up, live.
 */
function OverviewBody({ overview, loadedAt, loading, onChanged }: BodyProps) {
  const { configured, level, agent } = overview;
  if (!configured) {
    return <p className="sm-none">Agents with their own computer are not switched on here yet.</p>;
  }
  if (level === "off") {
    return (
      <p className="sm-none">
        Your agent is switched off on Concordium. That is for good: nothing here can turn it back on.
      </p>
    );
  }
  if (agent === null) {
    return level === "visitor" ? <AgentPreview level={level} /> : <NameForm loading={loading} onDone={onChanged} />;
  }
  return (
    <>
      {/* A half-made agent has nothing to stop, so the visitor is not told they can still stop it. */}
      {level === "visitor" && <VerifyFirst hasAgent={agent.state !== "creating"} />}
      {agent.state === "creating" ? (
        <BeingSetUp name={agent.name} canFinish={level !== "visitor"} loading={loading} onChanged={onChanged} />
      ) : (
        <LiveAgent agent={agent} level={level} loadedAt={loadedAt} loading={loading} onChanged={onChanged} />
      )}
    </>
  );
}

function VerifyFirst({ hasAgent }: { hasAgent: boolean }) {
  return (
    <section className="you-sec">
      <div>
        <h2 className="you-h">Verify yourself as the owner first</h2>
        <p className="you-sub">
          {hasAgent
            ? "Your agent does nothing until you are a verified owner again. You can still stop it here."
            : "Only a verified owner can have an agent with its own computer."}
        </p>
      </div>
      <div className="agt-actions">
        <Link className="pd-btn pd-btn--primary" href="/dashboard/settings/identity">
          Verify as the owner
        </Link>
      </div>
    </section>
  );
}

function NameForm({ loading, onDone }: { loading: boolean; onDone: () => void }) {
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const problem = nameProblem(name);
  const busy = creating || loading;

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || problem !== null) return;
    setCreating(true);
    setError(null);
    try {
      await createAgent(name);
    } catch (cause) {
      console.error("Making the agent failed:", messageOf(cause));
      setError(`No agent was made. ${messageOf(cause)}`);
    } finally {
      setCreating(false);
      // Whatever the answer, the page shows what the server now holds: a name taken by a second tab shows its agent.
      onDone();
    }
  }

  return (
    <section className="you-sec">
      <div>
        <h2 className="you-h">Choose a name</h2>
        <p className="you-sub">
          Choose with care: a name cannot be changed later, and it stays taken even after its agent is gone.
        </p>
      </div>
      <form className="agt-form" onSubmit={(event) => void create(event)}>
        <label className="you-field">
          <span className="you-label">Name</span>
          <input
            className="agt-input"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="my-agent"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-invalid={name !== "" && problem !== null}
            aria-describedby="agent-name-hint"
            disabled={creating}
            required
          />
        </label>
        <p id="agent-name-hint" className={name !== "" && problem !== null ? "you-line you-line--fail" : "you-line"} aria-live="polite">
          {name === ""
            ? `Lower-case letters, digits and single hyphens, ${NAME_MIN} to ${NAME_MAX} characters.`
            : (problem ?? "That works. Whether it is free is checked when you make your agent.")}
        </p>
        <div className="agt-actions">
          <button type="submit" className="pd-btn pd-btn--primary" disabled={busy || problem !== null}>
            {creating ? "Making…" : "Make my agent"}
          </button>
        </div>
        {error && (
          <p className="sm-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </section>
  );
}

interface BeingSetUpProps {
  name: string;
  /** Only a verified owner may finish it; a visitor is asked to verify first, above. */
  canFinish: boolean;
  loading: boolean;
  onChanged: () => void;
}

/**
 * An agent whose setup stopped part way. Nothing finishes it by itself: only its owner sending the same name again
 * carries on from where it stopped, and the server holds the name for them until then.
 */
function BeingSetUp({ name, canFinish, loading, onChanged }: BeingSetUpProps) {
  const [finishing, setFinishing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = finishing || loading;

  async function finish() {
    if (busy) return;
    setFinishing(true);
    setError(null);
    try {
      await createAgent(name);
    } catch (cause) {
      console.error("Finishing the agent's setup failed:", messageOf(cause));
      setError(`Setting up your agent did not finish. ${messageOf(cause)}`);
    } finally {
      setFinishing(false);
      // Whatever the answer, the page shows what the server now holds: a setup another tab finished shows its agent.
      onChanged();
    }
  }

  return (
    <>
      <Seal icon={<Bot size={16} />} title={name} line="Setting up your agent has not finished." />
      <section className="you-sec">
        <div>
          <h2 className="you-h">Finish setting up</h2>
          <p className="you-sub">
            {canFinish
              ? "The name is held for you. Finishing carries on from where setting up stopped and does not make a second agent."
              : "The name is held for you. Once you are a verified owner again, you can finish setting up here."}
          </p>
        </div>
        <div className="agt-actions">
          {canFinish && (
            <button type="button" className="pd-btn pd-btn--primary" onClick={() => void finish()} disabled={busy}>
              {finishing ? "Finishing…" : "Finish setting up"}
            </button>
          )}
          <button type="button" className="pd-btn" onClick={onChanged} disabled={busy}>
            Check again
          </button>
        </div>
        {error && (
          <p className="sm-error" role="alert">
            {error}
          </p>
        )}
      </section>
    </>
  );
}

interface LiveAgentProps {
  agent: AgentSummary;
  level: string;
  loadedAt: number;
  loading: boolean;
  onChanged: () => void;
}

function LiveAgent({ agent, level, loadedAt, loading, onChanged }: LiveAgentProps) {
  const stopped = agent.stopped || agent.state === "stopped";
  const computerTime = agent.caps?.computer_seconds;
  return (
    <>
      <section className="agt-hero" aria-label="Your agent">
        <AgentFigure className="agt-hero-figure" />
        <div className="agt-hero-words">
          <b>{agent.name}</b>
          <small>{levelWords(level)}</small>
        </div>
        <span className={stopped ? "pd-pill pd-pill--stop" : "pd-pill pd-pill--ok"}>{stopped ? "Stopped" : "Active"}</span>
      </section>
      <div className="agt-pair">
        {computerTime && <Allowance usage={computerTime} renewsAt={nextAllowanceAt(loadedAt)} />}
        <StopOrResume stopped={stopped} loading={loading} onChanged={onChanged} />
      </div>
    </>
  );
}

function Allowance({ usage, renewsAt }: { usage: CapUsage; renewsAt: number }) {
  const used = Math.max(0, usage.used);
  const cap = Math.max(0, usage.cap);
  // An allowance of nothing reads as used up.
  const percent = cap === 0 ? 100 : Math.min(100, Math.round((used / cap) * 100));
  return (
    <section className="you-sec">
      <div>
        <h2 className="you-h">Computer time today</h2>
        <p className="you-sub">Each command counts the seconds it ran. The allowance renews at {clockWords(renewsAt)}.</p>
      </div>
      <p className="sm-fact">
        <b>{durationWords(used)}</b> of {durationWords(cap)} used
      </p>
      <div
        className="wal-card-bar wal-card-bar--light"
        role="meter"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-label="Computer time used today"
      >
        <i style={{ width: `${percent}%` }} />
      </div>
    </section>
  );
}

function StopOrResume({ stopped, loading, onChanged }: { stopped: boolean; loading: boolean; onChanged: () => void }) {
  const [acting, setActing] = useState<"stop" | "resume" | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = acting !== null || loading;
  // The safe answer takes the focus when the question appears, so Enter or a second click never stops the agent.
  const focusOnMount = useCallback((node: HTMLButtonElement | null) => node?.focus(), []);

  async function act(which: "stop" | "resume") {
    if (busy) return;
    setActing(which);
    setError(null);
    try {
      await (which === "stop" ? stopAgent() : resumeAgent());
      setConfirming(false);
    } catch (cause) {
      console.error(which === "stop" ? "Stop now failed" : "Resume failed", cause);
      setError(`${which === "stop" ? "Your agent was not stopped." : "Your agent was not resumed."} ${messageOf(cause)}`);
    } finally {
      setActing(null);
      onChanged();
    }
  }

  if (stopped) {
    return (
      <section className="you-sec">
        <div>
          <h2 className="you-h">Stopped</h2>
          <p className="you-sub">
            Your agent does nothing until you resume it. Its computer stays asleep until your agent runs its next
            command.
          </p>
        </div>
        <div className="agt-actions">
          <button type="button" className="pd-btn pd-btn--primary" onClick={() => void act("resume")} disabled={busy}>
            {acting === "resume" ? "Resuming…" : "Resume"}
          </button>
        </div>
        {error && (
          <p className="sm-error" role="alert">
            {error}
          </p>
        )}
      </section>
    );
  }

  return (
    <section className="you-sec">
      <div>
        <h2 className="you-h">Stop now</h2>
        <p className="you-sub">
          Stops your agent at once. Commands that are running end, and it starts nothing new until you press Resume.
        </p>
      </div>
      {confirming ? (
        <>
          <p className="sm-fact">Stop your agent now?</p>
          <div className="agt-actions">
            <button type="button" className="pd-btn" ref={focusOnMount} onClick={() => setConfirming(false)} disabled={acting !== null}>
              Keep it running
            </button>
            <button type="button" className="pd-btn you-dlg-danger" onClick={() => void act("stop")} disabled={busy}>
              {acting === "stop" ? "Stopping…" : "Yes, stop it now"}
            </button>
          </div>
        </>
      ) : (
        <div className="agt-actions">
          <button type="button" className="pd-btn you-btn-danger" onClick={() => setConfirming(true)} disabled={busy}>
            Stop now
          </button>
        </div>
      )}
      {error && (
        <p className="sm-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
