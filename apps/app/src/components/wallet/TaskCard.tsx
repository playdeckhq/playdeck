"use client";

import { Ban, Pause, Play } from "@/components/ui/icons";

import { ZERO, ccdOf, moneyOf, percentUsed, shortHash, unitOf, type Budget, type BudgetState } from "@/lib/budgets";

const ENDS = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" });

const STATE_WORDS: Record<BudgetState, string> = {
  active: "Active",
  paused: "Paused",
  revoked: "Revoked",
  ended: "Ended",
};

/** What a card needs to draw. A saved budget, or the form's preview before it is saved. */
export type CardBudget = Pick<
  Budget,
  "name" | "asset" | "cap_micro_ccd" | "spent_micro_ccd" | "remaining_micro_ccd" | "ends_at" | "state" | "status" | "ask_above_micro_ccd" | "verified_only" | "payees"
> & { id?: string; hash?: string };

interface Props {
  budget: CardBudget;
  /** Shown while the owner edits the form: no actions, and a dashed edge. */
  preview?: boolean;
  busy?: boolean;
  onStatus?: (status: "active" | "paused" | "revoked") => void;
}

/**
 * A budget drawn as a card: what it is for, what is left of the cap, when it ends. A card for a task, not a bank
 * card: there is no number to steal on it and no network logo.
 */
export default function TaskCard({ budget, preview = false, busy = false, onStatus }: Props) {
  const used = percentUsed(budget);
  const live = budget.state === "active";
  const askAbove = BigInt(budget.ask_above_micro_ccd);
  const ends = new Date(budget.ends_at);
  return (
    <article className={`wal-card${live ? "" : " is-off"}${preview ? " is-preview" : ""}`} aria-label={`Budget ${budget.name}`}>
      <header className="wal-card-top">
        <h3 className="wal-card-name">{budget.name || "Untitled task"}</h3>
        {!live && <span className="wal-card-state">{STATE_WORDS[budget.state]}</span>}
      </header>
      <p className="wal-card-left">
        <b>{ccdOf(budget.remaining_micro_ccd)}</b>
        <span>of {moneyOf(budget.cap_micro_ccd, budget.asset)} left</span>
      </p>
      <div className="wal-card-bar" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={used} aria-label="Used of this budget">
        <i style={{ width: `${used}%` }} />
      </div>
      <dl className="wal-card-terms">
        <div>
          <dt>Ends</dt>
          <dd>{Number.isNaN(ends.getTime()) ? "Pick a date" : ENDS.format(ends)}</dd>
        </div>
        <div>
          <dt>Pays</dt>
          <dd>
            {budget.payees.length === 0 ? (budget.verified_only ? "Agents with a verified owner" : "Any seller") : budget.payees.length === 1 ? budget.payees[0] : `${budget.payees.length} sellers`}
          </dd>
        </div>
        <div>
          <dt>Asks you</dt>
          <dd>{askAbove === ZERO ? "Every spend" : `Above ${moneyOf(askAbove, budget.asset)}`}</dd>
        </div>
        <div>
          <dt>Pays in</dt>
          <dd>{unitOf(budget.asset)}</dd>
        </div>
      </dl>
      <footer className="wal-card-foot">
        <code title={budget.hash}>{budget.hash ? shortHash(budget.hash) : "Not saved yet"}</code>
        {onStatus && !preview && budget.state !== "revoked" && (
          <span className="wal-card-actions">
            {budget.status === "active" ? (
              <button type="button" className="wal-card-btn" disabled={busy} onClick={() => onStatus("paused")} aria-label={`Pause ${budget.name}`} title="Pause">
                <Pause size={13} aria-hidden="true" />
              </button>
            ) : (
              <button type="button" className="wal-card-btn" disabled={busy || budget.state === "ended"} onClick={() => onStatus("active")} aria-label={`Resume ${budget.name}`} title="Resume">
                <Play size={13} aria-hidden="true" />
              </button>
            )}
            <button type="button" className="wal-card-btn" disabled={busy} onClick={() => onStatus("revoked")} aria-label={`Revoke ${budget.name}`} title="Revoke for good">
              <Ban size={13} aria-hidden="true" />
            </button>
          </span>
        )}
      </footer>
    </article>
  );
}
