"use client";

import { useState } from "react";
import { X } from "@/components/ui/icons";

import { messageOf } from "@/lib/concordium";
import { UNITS, UNIT_NAMES, ZERO, createBudget, microOf, type Budget, type Unit } from "@/lib/budgets";

import TaskCard, { type CardBudget } from "./TaskCard";

interface Props {
  userId: string;
  onClose: () => void;
  onSaved: (budget: Budget) => void;
}

const DAY_MS = 86_400_000;

/** A date input's value a week from today, in the person's own time zone. */
function inAWeek(): string {
  const date = new Date(Date.now() + 7 * DAY_MS);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** The end of the chosen day, local time, as the API takes it: with its offset. */
function endOfDay(day: string): string {
  return new Date(`${day}T23:59:59`).toISOString();
}

/** "weather.example, news.example" -> ["weather.example", "news.example"]. */
function sellersOf(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

/** Giving the persona a budget, with the card it becomes drawn beside the form as it is filled in. */
export default function BudgetForm({ userId, onClose, onSaved }: Props) {
  const [name, setName] = useState("");
  const [unit, setUnit] = useState<Unit>("CCD");
  const [amount, setAmount] = useState("0.1");
  const [ends, setEnds] = useState(inAWeek);
  const [sellers, setSellers] = useState("");
  const [verifiedOnly, setVerifiedOnly] = useState(true);
  const [askEvery, setAskEvery] = useState(true);
  const [askAbove, setAskAbove] = useState("0.01");
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const cap = microOf(amount);
  const above = askEvery ? ZERO : microOf(askAbove);
  const payees = sellersOf(sellers);
  const invalid =
    name.trim() === "" ? "Name the task this budget is for."
    : cap === null || cap <= ZERO ? `Write the budget in ${unit}, for example 0.1.`
    : above === null ? `Write the no-tap limit in ${unit}.`
    : above > cap ? "The no-tap limit cannot be more than the budget."
    : ends === "" ? "Pick the day the budget ends."
    : null;

  const preview: CardBudget = {
    name: name.trim(),
    asset: unit,
    cap_micro_ccd: (cap ?? ZERO).toString(),
    spent_micro_ccd: "0",
    remaining_micro_ccd: (cap ?? ZERO).toString(),
    ends_at: ends ? endOfDay(ends) : "",
    state: "active",
    status: "active",
    ask_above_micro_ccd: (above ?? ZERO).toString(),
    verified_only: verifiedOnly,
    payees,
  };

  const save = async () => {
    if (invalid || cap === null || above === null) return;
    setSaving(true);
    setProblem(null);
    try {
      const saved = await createBudget(userId, {
        name: name.trim(),
        cap_micro_ccd: cap.toString(),
        ends_at: endOfDay(ends),
        payees,
        verified_only: verifiedOnly,
        ask_above_micro_ccd: above.toString(),
        asset: unit,
      });
      onSaved(saved);
    } catch (cause) {
      setProblem(messageOf(cause));
      setSaving(false);
    }
  };

  return (
    <div
      className="wal-sheet-back"
      role="dialog"
      aria-modal="true"
      aria-labelledby="wal-form-title"
      onClick={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !saving) onClose();
      }}
    >
      <div className="wal-sheet wal-form">
        <button type="button" className="pd-btn pd-btn--icon wal-sheet-close" onClick={onClose} disabled={saving} aria-label="Close">
          <X size={16} aria-hidden="true" />
        </button>
        <h2 className="pd-h" id="wal-form-title">
          Give your agent a budget
        </h2>
        <p className="wal-form-lead">It can spend inside this and nothing more. Each spend shows you the price first.</p>

        <div className="wal-form-grid">
          <form
            className="wal-form-fields"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <label className="wal-label">
              For
              <input className="wal-input" value={name} onChange={(event) => setName(event.target.value)} maxLength={80} placeholder="Planning the Lisbon trip" autoFocus />
            </label>
            <fieldset className="wal-fieldset">
              <legend>Pays in</legend>
              {UNITS.map((choice) => (
                <label className="wal-check" key={choice}>
                  <input type="radio" name="wal-unit-choice" checked={unit === choice} onChange={() => setUnit(choice)} />
                  {UNIT_NAMES[choice]}
                </label>
              ))}
              {unit === "EUDemo" && (
                <p className="wal-unit-note">
                  EUDemo moves only between accounts on its allow list. Your agent&apos;s account and the seller&apos;s must both be on it, or
                  the spend is refused before you are asked.
                </p>
              )}
            </fieldset>
            <label className="wal-label">
              Amount
              <span className="wal-input wal-input--unit">
                <input value={amount} onChange={(event) => setAmount(event.target.value)} inputMode="decimal" aria-describedby="wal-unit" />
                <span id="wal-unit">{unit}</span>
              </span>
            </label>
            <label className="wal-label">
              Ends
              <input className="wal-input" type="date" value={ends} onChange={(event) => setEnds(event.target.value)} />
            </label>
            <fieldset className="wal-fieldset">
              <legend>Who it can pay</legend>
              <label className="wal-check">
                <input type="checkbox" checked={verifiedOnly} onChange={(event) => setVerifiedOnly(event.target.checked)} />
                Only agents with a verified owner
              </label>
              <input
                className="wal-input"
                value={sellers}
                onChange={(event) => setSellers(event.target.value)}
                placeholder="Any seller, or list them: weather.example"
                aria-label="Sellers this budget may pay"
              />
            </fieldset>
            <fieldset className="wal-fieldset">
              <legend>When to ask you</legend>
              <label className="wal-check">
                <input type="radio" name="wal-ask" checked={askEvery} onChange={() => setAskEvery(true)} />
                Ask me for every spend
              </label>
              <label className="wal-check">
                <input type="radio" name="wal-ask" checked={!askEvery} onChange={() => setAskEvery(false)} />
                Only above
                <span className="wal-input wal-input--unit wal-input--small">
                  <input value={askAbove} onChange={(event) => setAskAbove(event.target.value)} inputMode="decimal" disabled={askEvery} aria-label={`No-tap limit in ${unit}`} />
                  <span>{unit}</span>
                </span>
              </label>
            </fieldset>
            {(problem ?? (name !== "" ? invalid : null)) && (
              <p className="wal-line wal-line--fail" role="alert">
                {problem ?? invalid}
              </p>
            )}
            <button type="submit" className="pd-btn pd-btn--primary wal-form-save" disabled={saving || invalid !== null}>
              {saving ? "Saving…" : "Save budget"}
            </button>
          </form>
          <div className="wal-form-preview" aria-label="How the budget will look">
            <TaskCard budget={preview} preview />
            <p>
              {unit === "CCD" ? "Testnet CCD only." : "EUDemo is a test euro token on testnet, not money."} It pays only prices in {unit}. Revoke it any
              time; a revoked budget pays nothing again.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
