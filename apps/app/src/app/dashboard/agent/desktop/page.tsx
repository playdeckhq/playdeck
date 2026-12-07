"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Bot } from "@/components/ui/icons";

import { AgentPreview } from "@/components/agent/AgentPreview";
import { Desktop } from "@/components/agent/desktop/Desktop";
import { WaitLine } from "@/components/ui/DotGrid";
import { useDashboard } from "@/contexts/DashboardContext";
import { getAgent, type AgentOverview } from "@/lib/agent-console";
import { FIRST_AGENT_RECORDING } from "@/lib/agent-desktop-recording";
import { CHAIN_UI } from "@/lib/chainUi";
import { messageOf } from "@/lib/concordium";

import { AgentFrame, LoadFailed, Seal, SwitchedOff } from "../AgentFrame";
import "@xterm/xterm/css/xterm.css";
import "./desktop.css";
import "./desktop-apps.css";

const TITLE = "Desktop";
const INTRO = "Your agent's own computer as a desktop: its terminal, files, browser and mail, opening as it works.";

/** /dashboard/agent/desktop: the agent's computer as a desktop the owner watches and asks things of. */
export default function DesktopRoute() {
  if (!CHAIN_UI) return <SwitchedOff title={TITLE} />;
  return <DesktopPage />;
}

function DesktopPage() {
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

  if (overview === null || !userId) {
    return (
      <AgentFrame title={TITLE} intro={INTRO}>
        {loadError ? <LoadFailed message={loadError} busy={settledTurn !== turn} onRetry={reload} /> : <WaitLine className="agt-quiet" label="Loading" />}
      </AgentFrame>
    );
  }
  return <DesktopBody overview={overview} userId={userId} />;
}

function DesktopBody({ overview, userId }: { overview: AgentOverview; userId: string }) {
  const { agent, level } = overview;
  if (!overview.configured) {
    return (
      <AgentFrame title={TITLE} intro={INTRO}>
        <p className="sm-none">Agents with their own computer are not switched on here yet.</p>
      </AgentFrame>
    );
  }
  if (level === "off") {
    return (
      <AgentFrame title={TITLE} intro={INTRO}>
        <p className="sm-none">Your agent is switched off on Concordium, and its computer with it. That is for good.</p>
      </AgentFrame>
    );
  }
  if (agent === null) return <NoAgentYet level={level} userId={userId} />;
  if (agent.state === "creating") {
    return (
      <AgentFrame title={TITLE} intro={INTRO}>
        <Seal
          icon={<Bot size={16} />}
          title={agent.name}
          line="Setting up your agent has not finished, so it has no desktop yet."
          aside={
            <Link className="pd-btn pd-btn--primary" href="/dashboard/agent">
              Finish setting up
            </Link>
          }
        />
      </AgentFrame>
    );
  }
  return (
    <div className="dk-page">
      <Desktop name={agent.name} level={level} userId={userId} />
    </div>
  );
}

/** Before there is an agent: a recording of the first one at work, and the one step that starts your own. */
function NoAgentYet({ level, userId }: { level: AgentOverview["level"]; userId: string }) {
  if (FIRST_AGENT_RECORDING === null) {
    return (
      <AgentFrame title={TITLE} intro={INTRO}>
        <AgentPreview level={level} tab="computer" />
      </AgentFrame>
    );
  }
  const verified = level !== "visitor";
  return (
    <div className="dk-page">
      <p className="dk-lead">
        <span>
          <b>You have no agent yet.</b> This is a recording of {FIRST_AGENT_RECORDING.agent}, the first one, doing a job on its own
          computer. Yours gets the same desktop.
        </span>
        <Link className="pd-btn pd-btn--primary" href={verified ? "/dashboard/agent" : "/dashboard/settings/identity"}>
          {verified ? "Choose a name" : "Prove you own it"}
        </Link>
      </p>
      <Desktop name={FIRST_AGENT_RECORDING.agent} level="facts" userId={userId} recording={FIRST_AGENT_RECORDING} />
    </div>
  );
}
