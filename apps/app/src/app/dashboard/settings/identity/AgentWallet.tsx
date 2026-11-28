"use client";

import { useState } from "react";

import { Button } from "@/components/ui";
import {
  buildAgentWalletMove,
  connectWallet,
  messageOf,
  recordSentStep,
  WalletRejected,
  type SentStep,
} from "@/lib/concordium";
import { SentFee } from "./SentFee";

interface AgentWalletProps {
  userId: string;
  ownerAccount: string;
}

type Stage = "idle" | "preparing" | "signing" | "finalizing" | "moved";

const STAGE_TEXT: Partial<Record<Stage, string>> = {
  preparing: "Having the replica's account sign its consent…",
  signing: "Approve the call in your wallet. It names the replica's own account as where it is paid.",
  finalizing: "Signed. Waiting for the chain to make it final…",
  moved: "Done. The Agent Registry now names the replica's own account, and buyers check payments against it.",
};

/**
 * Point the persona's agentWallet in the Agent Registry at its own account, so buyers pay the persona and can check
 * on Concordium that they do. Until then it is the owner's account, as the registry sets it at register.
 */
export function AgentWallet({ userId, ownerAccount }: AgentWalletProps) {
  const [stage, setStage] = useState<Stage>("idle");
  const [problem, setProblem] = useState<string | null>(null);
  const [sent, setSent] = useState<SentStep | null>(null);
  const working = stage === "preparing" || stage === "signing" || stage === "finalizing";

  async function move() {
    setProblem(null);
    try {
      setStage("preparing");
      const wallet = await connectWallet();
      if (wallet.account !== ownerAccount) {
        setProblem("Connect the account that owns this replica.");
        setStage("idle");
        return;
      }
      const prepared = await buildAgentWalletMove(userId, wallet.account);
      if (prepared.status === "done") {
        setStage("moved");
        return;
      }
      if (prepared.status === "unavailable" || prepared.transaction === null) {
        setProblem(prepared.reason ?? "Payments stay with your account for now.");
        setStage("idle");
        return;
      }
      setStage("signing");
      const signed = await wallet.sign(prepared.transaction, userId);
      setSent(signed);
      setStage("finalizing");
      await wallet.waitUntilFinal(signed.hash);
      await recordSentStep(userId, "set_wallet", signed, wallet.account);
      setStage("moved");
    } catch (cause) {
      setProblem(cause instanceof WalletRejected ? "Nothing was signed. Payments still go to your account." : messageOf(cause));
      setStage("idle");
    }
  }

  return (
    <section className="identity-section">
      <h2>Where buyers pay</h2>
      <p className="identity-lede">
        The Agent Registry names one account that is paid for this replica&rsquo;s calls. It starts as your account. Point
        it at the replica&rsquo;s own account and buyers that check Concordium pay the replica directly, and refuse to pay
        anyone else.
      </p>
      <div className="identity-actions">
        <Button variant="secondary" disabled={working || stage === "moved"} onClick={() => void move()}>
          Pay the replica&rsquo;s own account
        </Button>
      </div>
      {STAGE_TEXT[stage] && (
        <p className="identity-price-note" role="status">
          {STAGE_TEXT[stage]}
        </p>
      )}
      {sent && <SentFee sent={sent} />}
      {problem && (
        <p className="identity-price-note is-problem" role="alert">
          {problem}
        </p>
      )}
    </section>
  );
}
