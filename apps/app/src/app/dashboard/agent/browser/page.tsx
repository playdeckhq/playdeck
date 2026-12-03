"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Bot, ExternalLink, MonitorSmartphone } from "lucide-react";

import { WaitLine } from "@/components/ui/DotGrid";
import { useDashboard } from "@/contexts/DashboardContext";
import { getAgent, minutesWords, type AgentOverview } from "@/lib/agent-console";
import { getHandoff, OTHER_SITE_WORDS, SIGN_IN_WORDS, type Handoff } from "@/lib/agent-browser";
import { CHAIN_UI } from "@/lib/chainUi";
import { messageOf } from "@/lib/concordium";
import { AgentFrame, LoadFailed, Seal, SwitchedOff } from "../AgentFrame";

const TITLE = "Browser";
const INTRO =
  "Your agent can open web pages in its own browser. When a page asks for a password, a code or a check that you " +
  "are human, your agent asks you to do that part here, yourself.";

/** The browser's own idle limit (services/agents/src/browser.ts), said before a live view has told the page. */
const IDLE_LIMIT_MS = 10 * 60_000;

/** /dashboard/agent/browser: where the owner takes over their agent's browser for a sign-in or a check. */
export default function BrowserRoute() {
  if (!CHAIN_UI) return <SwitchedOff title={TITLE} />;
  return <BrowserPage />;
}

function BrowserPage() {
  const { user } = useDashboard();
  const userId = user?.id;

  const [overview, setOverview] = useState<AgentOverview | null>(null);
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
          <PageBody overview={overview} />
        </div>
      )}
    </AgentFrame>
  );
}

function PageBody({ overview }: { overview: AgentOverview }) {
  const { agent } = overview;
  if (!overview.configured) {
    return <p className="sm-none">Agents with their own browser are not switched on here yet.</p>;
  }
  if (overview.level === "off") {
    return <p className="sm-none">Your agent is switched off on Concordium, and its browser with it. That is for good.</p>;
  }
  if (agent === null) {
    return (
      <section className="you-sec">
        <p className="sm-none">You have no agent yet, so there is no browser to show.</p>
        <div className="agt-actions">
          <Link className="pd-btn pd-btn--primary" href="/dashboard/agent">
            Go to your agent
          </Link>
        </div>
      </section>
    );
  }
  if (agent.state === "creating") {
    return (
      <Seal
        icon={<Bot size={16} />}
        title={agent.name}
        line="Setting up your agent has not finished, so it has no browser yet."
        aside={
          <Link className="pd-btn pd-btn--primary" href="/dashboard/agent">
            Finish setting up
          </Link>
        }
      />
    );
  }
  if (overview.level !== "facts") {
    return (
      <section className="you-sec">
        <p className="sm-none">Your agent&apos;s browser needs proof on Concordium that you are an adult.</p>
        <div className="agt-actions">
          <Link className="pd-btn pd-btn--primary" href="/dashboard/settings/identity">
            Prove it
          </Link>
        </div>
      </section>
    );
  }
  return <LiveView stopped={agent.stopped} />;
}

function LiveView({ stopped }: { stopped: boolean }) {
  const [handoff, setHandoff] = useState<Handoff | null>(null);
  const [asking, setAsking] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  // A link past its time can no longer be opened, so it is taken off the page then, and the owner asks for a new one.
  useEffect(() => {
    if (handoff === null) return;
    const timer = window.setTimeout(() => setHandoff(null), Math.max(0, handoff.expires_at - Date.now()));
    return () => window.clearTimeout(timer);
  }, [handoff]);

  async function ask() {
    if (asking) return;
    setAsking(true);
    setFailure(null);
    setHandoff(null);
    try {
      setHandoff(await getHandoff());
    } catch (cause) {
      console.error("Making a live view failed", cause);
      setFailure(messageOf(cause));
    } finally {
      setAsking(false);
    }
  }

  const idleLimit = minutesWords(handoff?.idle_limit_ms ?? IDLE_LIMIT_MS);

  return (
    <>
      <section className="you-sec">
        <Seal
          icon={<MonitorSmartphone size={16} />}
          title="Take over the browser"
          line="Open this when your agent asks you to sign in or pass a check on a page."
        />
        {stopped ? (
          <p className="agt-quiet">
            Your agent is stopped, so its browser does nothing.{" "}
            <Link className="text-link" href="/dashboard/agent">
              Resume it
            </Link>{" "}
            to use the browser again.
          </p>
        ) : (
          <>
            <div className="agt-actions">
              {handoff === null ? (
                <button type="button" className="pd-btn pd-btn--primary" onClick={() => void ask()} disabled={asking}>
                  {asking ? "Getting the live view…" : "Get the live view"}
                </button>
              ) : (
                <a className="pd-btn pd-btn--primary" href={handoff.live_view_url} target="_blank" rel="noopener noreferrer">
                  Open the live view <ExternalLink size={14} aria-hidden="true" />
                </a>
              )}
            </div>
            {handoff !== null && (
              <p className="you-line you-line--ok" role="status">
                The live view opens in a new tab. Open it within 5 minutes, or get a new one. Don&apos;t share it: anyone
                with it can use your agent&apos;s browser.
              </p>
            )}
            {failure && (
              <p className="sm-error" role="alert">
                {failure}
              </p>
            )}
          </>
        )}
      </section>

      <section className="you-sec">
        <div>
          <h2 className="you-h">What you will see</h2>
        </div>
        <ul className="you-rows">
          <li className="you-row">
            <div className="you-row-words">
              <b>The page your agent has open</b>
              <span>You can click, type and scroll in it, as in your own browser.</span>
            </div>
          </li>
          <li className="you-row">
            <div className="you-row-words">
              <b>Your sign-in is yours</b>
              <span>{SIGN_IN_WORDS}</span>
            </div>
          </li>
          <li className="you-row">
            <div className="you-row-words">
              <b>It asks before it goes to another site</b>
              <span>{OTHER_SITE_WORDS}</span>
            </div>
          </li>
          <li className="you-row">
            <div className="you-row-words">
              <b>It closes by itself</b>
              <span>
                The browser closes {idleLimit} after your agent&apos;s last step or the last live view you got, and a
                sign-in in it is lost then. Your agent asks you again if it needs one.
              </span>
            </div>
          </li>
        </ul>
      </section>
    </>
  );
}
