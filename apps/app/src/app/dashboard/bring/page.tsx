"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

import BringFlow from "@/components/bring/BringFlow";
import BroughtList from "@/components/bring/BroughtList";
import { SentFee } from "@/app/dashboard/settings/identity/SentFee";
import { EmptyState } from "@/components/ui";
import { useDashboard } from "@/contexts/DashboardContext";
import { CHAIN_UI } from "@/lib/chainUi";
import { buildSwitchOffBrought, listBrought, recordBringStep, type BroughtAgent } from "@/lib/bring";
import { WalletRejected, connectWallet, messageOf, type SentStep } from "@/lib/concordium";

/** /dashboard/bring. While the chain screens are off, a short notice stands in for the page. */
export default function BringRoute() {
  if (!CHAIN_UI) {
    return (
      <div className="pd-page">
        <EmptyState
          title="This part of Playdeck is switched off for now."
          action={
            <Link className="pd-btn" href="/dashboard/chat">
              Back to Today
            </Link>
          }
        />
      </div>
    );
  }
  return <BringPage />;
}

/** Give any agent a verified owner on Concordium, and see or switch off the ones brought before. */
function BringPage() {
  const { user } = useDashboard();
  const userId = user?.id;
  const [agents, setAgents] = useState<BroughtAgent[]>([]);
  const [turn, setTurn] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [lastOff, setLastOff] = useState<SentStep | null>(null);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    listBrought(userId)
      .then((loaded) => {
        if (!cancelled) setAgents(loaded.agents);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setProblem(messageOf(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [userId, turn]);

  const reload = () => setTurn((current) => current + 1);

  const switchOff = async (agent: BroughtAgent) => {
    if (!userId) return;
    if (!window.confirm(`Switch off ${agent.name} for good? Every gate turns it away afterwards, and this cannot be undone.`)) return;
    setBusy(agent.token_id);
    setProblem(null);
    try {
      const wallet = await connectWallet();
      const built = await buildSwitchOffBrought(userId, agent.token_id, wallet.account);
      if (built.transaction !== null && !built.done) {
        const sent = await wallet.sign(built.transaction, userId);
        await wallet.waitUntilFinal(sent.hash);
        setLastOff(sent);
        await recordBringStep(userId, "switch_off", sent, wallet.account, agent.name);
      }
      reload();
    } catch (cause) {
      setProblem(cause instanceof WalletRejected ? "You did not approve it, so the agent stays on." : messageOf(cause));
    } finally {
      setBusy(null);
    }
  };

  if (!userId) return null;
  return (
    <div className="bring-page">
      <BringFlow userId={userId} onBrought={reload} />
      <BroughtList agents={agents} busy={busy} onSwitchOff={(agent) => void switchOff(agent)} />
      {lastOff && <SentFee sent={lastOff} />}
      {problem && (
        <p className="bring-note is-problem" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}
