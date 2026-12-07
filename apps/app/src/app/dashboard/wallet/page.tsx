"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Fingerprint, Plus, ReceiptText, RefreshCw, WalletCards } from "@/components/ui/icons";
import { DotGrid, WaitLine } from "@/components/ui/DotGrid";

import ApprovalSheet from "@/components/wallet/ApprovalSheet";
import BudgetForm from "@/components/wallet/BudgetForm";
import SpendLedger from "@/components/wallet/SpendLedger";
import TaskCard from "@/components/wallet/TaskCard";
import WalletSetup from "@/components/wallet/WalletSetup";
import { EmptyState } from "@/components/ui";
import { Starter, type StarterPoint } from "@/components/ui/Starter";
import { useDashboard } from "@/contexts/DashboardContext";
import { CHAIN_UI } from "@/lib/chainUi";
import { messageOf } from "@/lib/concordium";
import { getSpending, moneyOf, setBudgetStatus, type Spending } from "@/lib/budgets";

/** The spend a link opened the page on: Telegram's approve button links to /dashboard/wallet?spend=<id>. */
function spendInLink(): string | null {
  return typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("spend");
}

// What a budget does today, in the words of the form that makes one (components/wallet/BudgetForm.tsx).
const BUDGET_POINTS: readonly StarterPoint[] = [
  {
    icon: WalletCards,
    title: "A limit for each task",
    line: "Name the task, set the amount and the day it ends, and say who it may pay.",
  },
  {
    icon: Fingerprint,
    title: "You decide when it asks",
    line: "Every spend waits for your fingerprint, face or device PIN, or only the ones above an amount you pick.",
  },
  {
    icon: ReceiptText,
    title: "Every spend is listed",
    line: "Each one stays on this page with its price, and links to its receipt.",
  },
];

/** /dashboard/wallet. While the chain screens are off, a short notice stands in for the spending page. */
export default function WalletRoute() {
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
  return <WalletPage />;
}

/** What the persona may spend, what it asks to spend, and what it spent. */
function WalletPage() {
  const { user } = useDashboard();
  const userId = user?.id;

  const [spending, setSpending] = useState<Spending | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Each load is a turn; a turn is settled once its answer, or its failure, is in.
  const [turn, setTurn] = useState(0);
  const [settledTurn, setSettledTurn] = useState(-1);
  const [formOpen, setFormOpen] = useState(false);
  const [reviewing, setReviewing] = useState<string | null>(spendInLink);
  const [picked, setPicked] = useState<string | null>(spendInLink);
  const [busyBudget, setBusyBudget] = useState<string | null>(null);
  const [budgetNote, setBudgetNote] = useState<string | null>(null);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    getSpending(userId)
      .then((loaded) => {
        if (cancelled) return;
        // Why the vault did not answer is for whoever looks into it. The page says only that it is not available.
        if (!loaded.wallet.available) console.warn("Spending: the vault is not available.", loaded.wallet.problem);
        setSpending(loaded);
        setError(null);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(messageOf(cause));
      })
      .finally(() => {
        if (!cancelled) setSettledTurn(turn);
      });
    return () => {
      cancelled = true;
    };
  }, [userId, turn]);

  const reload = () => setTurn((current) => current + 1);
  const loading = settledTurn !== turn;

  const changeStatus = async (budgetId: string, status: "active" | "paused" | "revoked") => {
    if (!userId) return;
    if (status === "revoked" && !window.confirm("Revoke this budget? Your agent cannot spend from it again.")) return;
    setBusyBudget(budgetId);
    setBudgetNote(null);
    try {
      await setBudgetStatus(userId, budgetId, status);
      reload();
    } catch (cause) {
      setBudgetNote(messageOf(cause));
    } finally {
      setBusyBudget(null);
    }
  };

  const budgets = spending?.budgets ?? [];
  const spends = spending?.spends ?? [];
  const waiting = spends.filter((spend) => spend.status === "pending");
  const here = typeof window === "undefined" ? "" : window.location.hostname;
  const hasPasskeyHere = (spending?.passkeys ?? []).some((passkey) => passkey.rp_id === here);
  const ready = Boolean(spending?.wallet.available && spending.wallet.account && hasPasskeyHere);
  const sheetSpend = spends.find((spend) => spend.id === reviewing);

  return (
    <div className="pd-page">
      <div className="pd-filters">
        <p className="wal-promise">Your agent spends only inside budgets you set. Each spend shows the price and waits for your tap.</p>
        <button type="button" className="pd-btn pd-btn--icon" onClick={reload} disabled={loading} aria-label="Load again" title="Load again">
          {loading ? <DotGrid /> : <RefreshCw size={14} aria-hidden="true" />}
        </button>
        <button type="button" className="pd-btn pd-btn--primary" onClick={() => setFormOpen(true)} disabled={!userId}>
          <Plus size={14} aria-hidden="true" /> New budget
        </button>
      </div>

      <div className="wal-scroll">
        {error && (
          <p className="pd-empty" role="alert">
            Spending could not be loaded: {error}
          </p>
        )}
        {!error && spending === null && <WaitLine className="pd-empty" label="Loading" />}

        {waiting.length > 0 && (
          <section className="wal-waiting" aria-labelledby="wal-waiting-title">
            <h2 className="pd-h" id="wal-waiting-title">
              Needs you
            </h2>
            <ul>
              {waiting.map((spend) => (
                <li key={spend.id}>
                  <b>{moneyOf(spend.amount_micro_ccd, spend.asset)}</b>
                  <span>
                    to {spend.host}
                    <small>{spend.request.task ?? "No budget"}</small>
                  </span>
                  <button type="button" className="pd-btn pd-btn--primary" onClick={() => setReviewing(spend.id)}>
                    Review
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {spending && (
          <section className="wal-budgets" aria-labelledby="wal-budgets-title">
            <h2 className="pd-h" id="wal-budgets-title" hidden={budgets.length === 0}>
              Budgets
            </h2>
            {budgets.length === 0 ? (
              <Starter
                tone="green"
                title="Let your agent pay, inside a limit you set"
                body="A budget is money for one task. Your agent can spend inside it and nothing more, and each spend shows you the price first."
                points={BUDGET_POINTS}
                action={
                  <button type="button" className="pd-btn pd-btn--primary" onClick={() => setFormOpen(true)} disabled={!userId}>
                    <Plus size={14} aria-hidden="true" /> Give your agent its first budget
                  </button>
                }
              />
            ) : (
              <div className="wal-cards">
                {budgets.map((budget) => (
                  <TaskCard key={budget.id} budget={budget} busy={busyBudget === budget.id} onStatus={(status) => void changeStatus(budget.id, status)} />
                ))}
              </div>
            )}
            {budgetNote && (
              <p className="wal-line wal-line--fail" role="alert">
                {budgetNote}
              </p>
            )}
          </section>
        )}

        {spending && userId && !ready && (
          <WalletSetup userId={userId} ownerName={user?.email ?? ""} wallet={spending.wallet} passkeys={spending.passkeys} onChanged={reload} />
        )}

        {spending && <SpendLedger spends={spends} passkeys={spending.passkeys} picked={picked} onPick={setPicked} onReview={setReviewing} />}

        {spending && userId && ready && (
          <details className="wal-more">
            <summary>Account and passkeys</summary>
            <WalletSetup userId={userId} ownerName={user?.email ?? ""} wallet={spending.wallet} passkeys={spending.passkeys} onChanged={reload} />
          </details>
        )}
      </div>

      {formOpen && userId && (
        <BudgetForm
          userId={userId}
          onClose={() => setFormOpen(false)}
          onSaved={() => {
            setFormOpen(false);
            reload();
          }}
        />
      )}
      {sheetSpend && userId && (
        <ApprovalSheet
          userId={userId}
          spend={sheetSpend}
          budget={budgets.find((budget) => budget.id === sheetSpend.budget_id)}
          hasPasskey={hasPasskeyHere}
          onClose={() => setReviewing(null)}
          onChanged={reload}
          onChangeBudget={() => {
            setReviewing(null);
            setFormOpen(true);
          }}
        />
      )}
    </div>
  );
}
