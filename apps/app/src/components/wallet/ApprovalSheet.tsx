"use client";

import { useEffect, useState } from "react";
import { BadgeCheck, Check, ExternalLink, Fingerprint, X } from "@/components/ui/icons";

import { messageOf } from "@/lib/concordium";
import {
  HUNDRED,
  ZERO,
  accountLink,
  approveSpend,
  UNIT_NAMES,
  ccdOf,
  moneyOf,
  unitOf,
  declineSpend,
  shortHash,
  transactionLink,
  unlockName,
  type Approved,
  type Budget,
  type SellerTerms,
  type Spend,
} from "@/lib/budgets";
import { passkeysSupported } from "@/lib/webauthn";

interface Props {
  userId: string;
  spend: Spend;
  budget: Budget | undefined;
  hasPasskey: boolean;
  onClose: () => void;
  /** Called after the spend changed, so the page loads it again. */
  onChanged: () => void;
  onChangeBudget: () => void;
}

type Step = { kind: "ready" } | { kind: "working"; what: "approve" | "decline" } | { kind: "paid"; result: Approved } | { kind: "failed"; message: string };

function secondsLeft(expiresAt: string): number {
  return Math.max(0, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000));
}

function clock(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

// A body is shown by its first line, cut here, so a long one cannot push the price and payee off the sheet.
const BODY_PREVIEW_CHARACTERS = 120;

function firstLine(text: string): string {
  const line = text.split("\n", 1)[0];
  return line.length > BODY_PREVIEW_CHARACTERS ? `${line.slice(0, BODY_PREVIEW_CHARACTERS - 1)}…` : line;
}

/** What is known about the payee, and why the budget lets the persona pay it. */
function payeeNote(seller: SellerTerms | undefined, budget: Budget | undefined): string {
  if (!seller) return "This seller was not checked on Concordium.";
  if (seller.verdict === "verified") {
    return `This account is the registered wallet of agent ${seller.token_id ?? seller.badge ?? ""}, active on Concordium.`;
  }
  if (seller.verdict === "refused") return "Concordium shows this account is not the wallet of the agent the seller named.";
  const unknown = "No agent registered on Concordium could be tied to this seller.";
  if (!budget) return unknown;
  return budget.verified_only
    ? `${unknown} ${budget.name} pays only agents with a verified owner, so this payment will be refused.`
    : `${unknown} ${budget.name} also pays unverified sellers, so it allows this one.`;
}

/**
 * The approval sheet: the price first, then who is paid, what for and out of which budget. The tap signs exactly
 * what is shown here; the server refuses anything else.
 */
export default function ApprovalSheet({ userId, spend, budget, hasPasskey, onClose, onChanged, onChangeBudget }: Props) {
  const [step, setStep] = useState<Step>({ kind: "ready" });
  const [left, setLeft] = useState(() => secondsLeft(spend.expires_at));

  useEffect(() => {
    const timer = window.setInterval(() => setLeft(secondsLeft(spend.expires_at)), 1000);
    return () => window.clearInterval(timer);
  }, [spend.expires_at]);

  const amount = BigInt(spend.amount_micro_ccd);
  const remaining = budget ? BigInt(budget.remaining_micro_ccd) : null;
  const after = remaining === null ? null : remaining > amount ? remaining - amount : ZERO;
  const cap = budget ? BigInt(budget.cap_micro_ccd) : null;
  const afterShare = after !== null && cap !== null && cap > ZERO ? Number((after * HUNDRED) / cap) : 0;
  const waiting = spend.status === "pending" && left > 0;
  const working = step.kind === "working";
  const unlock = unlockName();

  const approve = async () => {
    setStep({ kind: "working", what: "approve" });
    try {
      const result = await approveSpend(userId, spend.id);
      setStep(result.paid ? { kind: "paid", result } : { kind: "failed", message: result.error ?? "The payment did not go through. Nothing was paid." });
      onChanged();
    } catch (cause) {
      // The browser's own words when the owner closes the passkey prompt, said plainly.
      const cancelled = cause instanceof DOMException && cause.name === "NotAllowedError";
      setStep({ kind: "failed", message: cancelled ? "The passkey prompt was closed. Nothing was paid." : messageOf(cause) });
    }
  };

  const decline = async () => {
    setStep({ kind: "working", what: "decline" });
    try {
      await declineSpend(userId, spend.id);
      onChanged();
      onClose();
    } catch (cause) {
      setStep({ kind: "failed", message: messageOf(cause) });
    }
  };

  return (
    <div
      className="wal-sheet-back"
      role="dialog"
      aria-modal="true"
      aria-labelledby="wal-sheet-amount"
      onClick={(event) => {
        if (event.target === event.currentTarget && !working) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !working) onClose();
      }}
    >
      <div className="wal-sheet">
        <button type="button" className="pd-btn pd-btn--icon wal-sheet-close" onClick={onClose} disabled={working} aria-label="Close" autoFocus>
          <X size={16} aria-hidden="true" />
        </button>

        <p className="wal-sheet-lead">Your agent asks to pay</p>
        <p className="wal-sheet-amount" id="wal-sheet-amount">
          {ccdOf(amount)} <span>{unitOf(spend.asset)}</span>
        </p>

        <dl className="wal-sheet-terms">
          <div>
            <dt>To</dt>
            <dd>
              <a href={accountLink(spend.payee)} target="_blank" rel="noreferrer" title={spend.payee}>
                <code>{shortHash(spend.payee)}</code>
              </a>
              {spend.request.seller?.verdict === "verified" && (
                <span className="wal-badge">
                  <BadgeCheck size={13} aria-hidden="true" /> Verified agent on Concordium
                </span>
              )}
              <small>{payeeNote(spend.request.seller, budget)}</small>
            </dd>
          </div>
          <div>
            <dt>For</dt>
            <dd>
              An answer from <b>{spend.host}</b>
              <small title={spend.url}>{spend.url}</small>
            </dd>
          </div>
          {spend.request.body !== undefined && (
            <div>
              <dt>Sends</dt>
              <dd>
                A request body with the question
                <small title={spend.request.body}>
                  <code>{firstLine(spend.request.body)}</code>
                </small>
              </dd>
            </div>
          )}
          <div>
            <dt>Budget</dt>
            <dd>{spend.request.task ?? "None"}</dd>
          </div>
          <div>
            <dt>Paid in</dt>
            <dd>{UNIT_NAMES[unitOf(spend.asset)]}</dd>
          </div>
        </dl>

        {budget && after !== null && (
          <div className="wal-sheet-left">
            <p>
              Leaves {ccdOf(after)} of {moneyOf(budget.cap_micro_ccd, budget.asset)} in this budget
            </p>
            <div className="wal-card-bar wal-card-bar--light" aria-hidden="true">
              <i style={{ width: `${100 - afterShare}%` }} />
            </div>
          </div>
        )}

        {step.kind === "paid" && (
          <div className="wal-sheet-done" role="status">
            <Check size={16} aria-hidden="true" />
            <p>
              Paid. Receipt <code>{shortHash(step.result.receipt_hash ?? spend.hash)}</code>
              {step.result.paid && (
                <>
                  {" "}
                  · Transaction{" "}
                  <a href={transactionLink(step.result.paid.transaction)} target="_blank" rel="noreferrer">
                    <code>{shortHash(step.result.paid.transaction)}</code> <ExternalLink size={11} aria-hidden="true" />
                  </a>
                </>
              )}
            </p>
          </div>
        )}
        {step.kind === "failed" && (
          <p className="wal-line wal-line--fail" role="alert">
            {step.message}
          </p>
        )}

        {step.kind !== "paid" && (
          <>
            <div className="wal-sheet-actions">
              <button
                type="button"
                className="pd-btn pd-btn--primary wal-sheet-approve"
                onClick={() => void approve()}
                disabled={!waiting || working || !hasPasskey || !passkeysSupported()}
              >
                <Fingerprint size={16} aria-hidden="true" />
                {working && step.what === "approve" ? "Waiting for your device…" : `Approve with ${unlock}`}
              </button>
              <div className="wal-sheet-secondary">
                <button type="button" className="pd-btn" onClick={() => void decline()} disabled={spend.status !== "pending" || working}>
                  Decline
                </button>
                <button type="button" className="pd-btn" onClick={onChangeBudget} disabled={working}>
                  Change budget
                </button>
              </div>
            </div>
            <p className="wal-sheet-foot">
              {!hasPasskey
                ? "Add a passkey on this device first. Your agent cannot pay without your tap."
                : waiting
                  ? `This request ends in ${clock(left)}. Your tap signs exactly this amount, payee and budget.`
                  : "This request has ended. Your agent asks again when it still needs it."}
            </p>
          </>
        )}
        {step.kind === "paid" && (
          <button type="button" className="pd-btn wal-sheet-close-done" onClick={onClose}>
            Done
          </button>
        )}
      </div>
    </div>
  );
}
