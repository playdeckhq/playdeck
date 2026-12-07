"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { PenLine, X } from "@/components/ui/icons";

import { messageOf } from "@/lib/concordium";
import { decideLesson, onLessonsLearned, type Lesson } from "@/lib/learned";

// Long enough to read a lesson and reach for Keep; the lesson stays on the Learned page either way.
const SHOW_MS = 12_000;
const AFTER_ANSWER_MS = 2_500;

type Answer = "kept" | "removed";

/**
 * "Learned: …" right after the owner approves a draft they edited, with Keep and Undo. Mount it on any page where
 * drafts are approved; only the newest one on screen shows a lesson.
 */
export default function LearnedToaster() {
  const [lessons, setLessons] = useState<Lesson[] | null>(null);
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(
    () =>
      onLessonsLearned((learned) => {
        setLessons(learned);
        setAnswer(null);
        setError(null);
      }),
    [],
  );

  useEffect(() => {
    if (lessons === null || busy || error !== null) return;
    const timer = setTimeout(() => setLessons(null), answer ? AFTER_ANSWER_MS : SHOW_MS);
    return () => clearTimeout(timer);
  }, [lessons, answer, busy, error]);

  if (lessons === null) return null;

  async function decide(status: Answer) {
    if (lessons === null) return;
    setBusy(true);
    setError(null);
    try {
      await Promise.all(lessons.flatMap((lesson) => (lesson.id ? [decideLesson(lesson.id, status)] : [])));
      setAnswer(status);
    } catch (cause) {
      console.error("Answering a learned lesson failed", cause);
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="lrn-toast" role="status" aria-live="polite">
      <span className="lrn-toast-ico" aria-hidden="true">
        <PenLine size={15} />
      </span>
      <div className="lrn-toast-body">
        <b>{answer === "kept" ? "Kept" : answer === "removed" ? "Removed. I won’t write this way" : "Learned from your edit"}</b>
        {answer !== "removed" &&
          lessons.map((lesson) => (
            <p key={lesson.id ?? lesson.rule}>{lesson.text}</p>
          ))}
        {error && <p className="lrn-toast-error">That did not save. {error}</p>}
        {answer === null && (
          <div className="lrn-toast-actions">
            <button type="button" className="pd-btn pd-btn--primary" onClick={() => void decide("kept")} disabled={busy}>
              Keep
            </button>
            <button type="button" className="pd-btn" onClick={() => void decide("removed")} disabled={busy}>
              Undo
            </button>
            <Link className="lrn-link" href="/dashboard/learned">
              See what I learned
            </Link>
          </div>
        )}
      </div>
      <button type="button" className="lrn-toast-close" onClick={() => setLessons(null)} aria-label="Close">
        <X size={13} aria-hidden="true" />
      </button>
    </div>
  );
}
