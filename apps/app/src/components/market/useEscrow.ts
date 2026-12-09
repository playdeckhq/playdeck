"use client";

import { useCallback, useState } from "react";

import { ChainRefused, WalletRejected, connectWallet, messageOf, type SentStep } from "@/lib/concordium";
import { confirmEscrow, prepareEscrow, sponsorEscrow } from "@/lib/market-api";
import { ESCROW_REFUSALS, escrowCall, loadPending, pendingIsSettled, savePending, type Deal, type EscrowAction, type PendingStep } from "@/lib/market";

/** Where one escrow step stands, from finding the wallet to Playdeck recording it. */
export type EscrowPhase =
  | { kind: "idle" }
  | { kind: "connecting" }
  | { kind: "awaiting-connection" }
  | { kind: "preparing" }
  | { kind: "approving" }
  | { kind: "finalizing"; hash: string }
  | { kind: "recording"; hash: string }
  | { kind: "done"; hash: string };

export interface EscrowRun {
  phase: EscrowPhase;
  action: EscrowAction | null;
  /** The last transaction sent, with who paid its fee. */
  sent: SentStep | null;
  error: string | null;
  /** A plain note, such as the owner declining in the wallet. Not a failure. */
  notice: string | null;
  /**
   * A transaction sent earlier that Playdeck has not confirmed yet, kept in this browser. While it is here the step
   * is not offered again: "Check again" asks the API about the same transaction instead.
   */
  pending: PendingStep | null;
  busy: boolean;
  start: (action: EscrowAction) => void;
  checkAgain: () => void;
  clearMessages: () => void;
}

// When the wallet has seen a transaction final, the API's node can still be a block behind: it is asked a few times
// before the page leaves it as "Check again".
const RECORD_TRIES = 5;
const RECORD_PAUSE_MS = 3_000;

const pause = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

/**
 * Runs one escrow step for one deal with the owner's Concordium wallet (the buyer's open and release, the seller's
 * deliver and claim, either side's refund): the API prepares the call and its fee payer co-signs it when it will, the
 * owner approves it in the wallet, the chain makes it final, and the API checks it against the deal and records it.
 * `onDeal` gets the deal as it then is.
 */
export function useEscrow(deal: Deal, onDeal: (deal: Deal) => void): EscrowRun {
  const [phase, setPhase] = useState<EscrowPhase>({ kind: "idle" });
  const [action, setAction] = useState<EscrowAction | null>(null);
  const [sent, setSent] = useState<SentStep | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Read once from the browser when the card first draws; from then on this state is the one copy the card uses.
  const [kept, setKept] = useState<PendingStep | null>(() => (typeof window === "undefined" ? null : loadPending(deal.id)));
  const pending = kept !== null && !pendingIsSettled(kept, deal) ? kept : null;

  const keep = useCallback(
    (step: PendingStep | null) => {
      savePending(deal.id, step);
      setKept(step);
    },
    [deal.id],
  );

  const record = useCallback(
    async (step: PendingStep) => {
      setPhase({ kind: "recording", hash: step.hash });
      for (let attempt = 1; attempt <= RECORD_TRIES; attempt += 1) {
        const answer = await confirmEscrow(deal.id, step.action, step.hash, step.account);
        if (!answer.pending) {
          keep(null);
          onDeal(answer.deal);
          setPhase({ kind: "done", hash: step.hash });
          return;
        }
        if (attempt < RECORD_TRIES) await pause(RECORD_PAUSE_MS);
      }
      setNotice("Sent. Concordium has not shown it as final to Playdeck yet. Check again in a minute.");
      setPhase({ kind: "idle" });
    },
    [deal.id, keep, onDeal],
  );

  const start = useCallback(
    (next: EscrowAction) => {
      setAction(next);
      setError(null);
      setNotice(null);
      setSent(null);
      const run = async () => {
        setPhase({ kind: "connecting" });
        const wallet = await connectWallet(() => setPhase({ kind: "awaiting-connection" }));
        setPhase({ kind: "preparing" });
        const { call, amountMicroCcd } = escrowCall(await prepareEscrow(deal.id, next), next);
        setPhase({ kind: "approving" });
        const step = await wallet.sendCall(call, amountMicroCcd, () => sponsorEscrow(deal.id, next, wallet.account));
        setSent(step);
        // Kept before anything else can fail: from here on the money may have moved.
        const kept: PendingStep = { action: next, hash: step.hash, account: wallet.account, at: Date.now() };
        keep(kept);
        setPhase({ kind: "finalizing", hash: step.hash });
        await wallet.waitUntilFinal(step.hash);
        await record(kept);
      };
      run().catch((cause: unknown) => {
        if (cause instanceof WalletRejected) setNotice(cause.message);
        else if (cause instanceof ChainRefused && cause.code !== null && ESCROW_REFUSALS[cause.code]) {
          // The transaction was final and refused, so nothing moved and the kept step is no longer worth checking.
          keep(null);
          setError(`${ESCROW_REFUSALS[cause.code]} Nothing changed.`);
        } else setError(messageOf(cause));
        setPhase({ kind: "idle" });
      });
    },
    [deal.id, keep, record],
  );

  const checkAgain = useCallback(() => {
    if (pending === null) return;
    setAction(pending.action);
    setError(null);
    setNotice(null);
    record(pending).catch((cause: unknown) => {
      setError(messageOf(cause));
      setPhase({ kind: "idle" });
    });
  }, [pending, record]);

  const clearMessages = useCallback(() => {
    setError(null);
    setNotice(null);
  }, []);

  const busy = phase.kind !== "idle" && phase.kind !== "done";
  return { phase, action, sent, error, notice, pending, busy, start, checkAgain, clearMessages };
}
