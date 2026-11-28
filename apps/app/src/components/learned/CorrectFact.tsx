"use client";

import { useState, type FormEvent } from "react";

import { messageOf } from "@/lib/concordium";
import { correctFact, type LearnedFact } from "@/lib/learned";

// The API refuses longer facts, so the box stops at the same length.
const MAX_FACT = 280;

/** The owner's wording for a fact. The old fact is kept as replaced, not deleted. */
export default function CorrectFact({
  id,
  fact,
  onCorrected,
  onCancel,
}: {
  id: string;
  fact: string;
  onCorrected: (corrected: LearnedFact) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(fact);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const text = draft.trim();
  const unchanged = text === fact.trim();

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (text === "" || unchanged || saving) return;
    setSaving(true);
    setError(null);
    try {
      const { fact: corrected } = await correctFact(id, text);
      onCorrected(corrected);
    } catch (cause) {
      console.error("Correcting a fact failed", cause);
      setError(`That correction was not saved. ${messageOf(cause)}`);
      setSaving(false);
    }
  }

  return (
    <form className="lrn-correct" onSubmit={(event) => void save(event)}>
      <label className="pd-field lrn-correct-field">
        <span className="sr-only">Corrected fact</span>
        <input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          maxLength={MAX_FACT}
          disabled={saving}
          autoFocus
        />
      </label>
      <div className="lrn-correct-actions">
        <button type="submit" className="pd-btn pd-btn--primary" disabled={saving || text === "" || unchanged}>
          {saving ? "Saving…" : "Save correction"}
        </button>
        <button type="button" className="pd-btn" onClick={onCancel} disabled={saving}>
          Cancel
        </button>
        <small>The old fact is kept as replaced, and a receipt is written.</small>
      </div>
      {error && (
        <p className="lrn-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
