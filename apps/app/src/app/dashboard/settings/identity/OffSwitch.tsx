"use client";

import { useState } from "react";

import { Button, Input } from "@/components/ui";
import {
  buildSwitchOff,
  connectWallet,
  messageOf,
  recordSentStep,
  refreshConcordiumState,
  switchOffWithTestKey,
  WalletRejected,
  type ConcordiumState,
  type SentStep,
} from "@/lib/concordium";
import { SentFee } from "./SentFee";

// What has to be typed before the switch can be thrown. Revoking cannot be undone, so one slip must not do it.
const CONFIRMATION = "switch off";

interface OffSwitchProps {
  userId: string;
  /** The persona's number in the Agent Registry, named so the owner sees exactly what is switched off. */
  agentNumber: string | null;
  /** True on a developer's machine that has a test key in place of a wallet. */
  testKey: boolean;
  onSwitchedOff: (state: ConcordiumState) => void;
}

type Stage = "closed" | "confirming" | "wallet" | "signing" | "finalizing" | "test-key";

const STAGE_TEXT: Partial<Record<Stage, string>> = {
  wallet: "Waiting for your Concordium wallet…",
  signing: "Approve the call in your wallet. It switches off the replica\u2019s entry in the Agent Registry.",
  finalizing: "Signed. Waiting for the chain to make it final…",
  "test-key": "Switching off with the local test key…",
};

/** The owner's off switch: one call from their own account that revokes the persona on Concordium. */
export function OffSwitch({ userId, agentNumber, testKey, onSwitchedOff }: OffSwitchProps) {
  const [stage, setStage] = useState<Stage>("closed");
  const [typed, setTyped] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [sent, setSent] = useState<SentStep | null>(null);

  const confirmed = typed.trim().toLowerCase() === CONFIRMATION;
  const working = stage !== "closed" && stage !== "confirming";

  async function throwIt(how: "wallet" | "test-key") {
    setProblem(null);
    try {
      if (how === "test-key") {
        setStage("test-key");
        onSwitchedOff(await switchOffWithTestKey(userId));
        return;
      }
      setStage("wallet");
      const wallet = await connectWallet();
      const { transaction } = await buildSwitchOff(userId, wallet.account);
      setStage("signing");
      const signed = await wallet.sign(transaction, userId);
      setSent(signed);
      setStage("finalizing");
      await wallet.waitUntilFinal(signed.hash);
      const receipt = recordSentStep(userId, "switch_off", signed, wallet.account).then(
        () => null,
        (cause: unknown) => `Switched off, but its receipt was not written: ${messageOf(cause)}`,
      );
      onSwitchedOff(await refreshConcordiumState(userId));
      const unwritten = await receipt;
      if (unwritten !== null) setProblem(unwritten);
    } catch (cause) {
      // Declining in the wallet is the owner changing their mind. Nothing happened, and that is said plainly.
      setProblem(cause instanceof WalletRejected ? "Nothing was signed. The replica is still on." : messageOf(cause));
      setStage("confirming");
    }
  }

  return (
    <section className="identity-section">
      <h2>Off switch</h2>
      <p className="identity-lede">
        One call from your own account switches this replica off on Concordium. From then on every gate turns it away,
        it takes no calls from outside agents, and it signs none of its own. It cannot be undone: the entry stays on
        chain, marked as revoked. Taking an app away from the replica at the app itself, for example in your Google
        account, also works at any time and needs nothing from us.
      </p>

      {stage === "closed" ? (
        <Button variant="secondary" onClick={() => setStage("confirming")}>
          Switch this replica off…
        </Button>
      ) : (
        <div className="identity-off">
          <label className="identity-off-field">
            <span>
              To switch off {agentNumber ? `agent ${agentNumber}` : "this replica"} for good, type <b>{CONFIRMATION}</b>
            </span>
            <Input value={typed} onChange={(event) => setTyped(event.target.value)} autoComplete="off" disabled={working} />
          </label>
          <div className="identity-actions">
            <Button variant="destructive" disabled={!confirmed || working} onClick={() => void throwIt("wallet")}>
              Sign it in my wallet
            </Button>
            {testKey && (
              <Button variant="secondary" disabled={!confirmed || working} onClick={() => void throwIt("test-key")}>
                Use the test key
              </Button>
            )}
            <Button
              variant="tertiary"
              disabled={working}
              onClick={() => {
                setStage("closed");
                setTyped("");
                setProblem(null);
              }}
            >
              Keep it on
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
        </div>
      )}
    </section>
  );
}
