"use client";

import { useState } from "react";
import { ChevronDown } from "@/components/ui/icons";

import { dayOf } from "@/components/learned/FactSource";
import type { Lesson } from "@/lib/learned";

/** One habit the owner's edits taught, with the edits that show it and the owner's say over it. */
export default function LessonRow({
  lesson,
  isNew,
  canDecide,
  busy,
  onDecide,
}: {
  lesson: Lesson;
  isNew: boolean;
  /** False until the server stores lessons. */
  canDecide: boolean;
  busy: boolean;
  onDecide: (status: "kept" | "removed") => void;
}) {
  const [open, setOpen] = useState(false);
  const learned = dayOf(lesson.first_seen);
  const examplesId = `lrn-ex-${lesson.rule}`;

  return (
    <li className={`lrn-row lrn-lesson is-${lesson.status}`}>
      <div className="lrn-row-main">
        <p className="lrn-lesson-text">{lesson.text}</p>
        <div className="lrn-meta">
          {lesson.status === "kept" ? (
            <span className="pd-pill pd-pill--ok">Kept</span>
          ) : lesson.status === "removed" ? (
            <span className="pd-pill">Removed</span>
          ) : (
            isNew && <span className="pd-pill lrn-pill-new">New</span>
          )}
          <span>
            Seen in {lesson.evidence} of your edits
            {learned && `, learned ${learned}`}
          </span>
          {lesson.examples.length > 0 && (
            <button
              type="button"
              className="lrn-link"
              aria-expanded={open}
              aria-controls={examplesId}
              onClick={() => setOpen((value) => !value)}
            >
              {open ? "Hide the edits" : "Show the edits"}
              <ChevronDown size={13} aria-hidden="true" className={open ? "is-open" : undefined} />
            </button>
          )}
        </div>
        {open && (
          <ol id={examplesId} className="lrn-diff">
            {lesson.examples.map((example, index) => (
              <li key={index}>
                <span className="lrn-diff-label">Draft</span>
                <del>{example.before}</del>
                <span className="lrn-diff-label">You sent</span>
                {example.after ? <ins>{example.after}</ins> : <em>Cut</em>}
              </li>
            ))}
          </ol>
        )}
      </div>
      {canDecide && (
        <div className="lrn-actions">
          {lesson.status === "removed" ? (
            <button type="button" className="pd-btn" onClick={() => onDecide("kept")} disabled={busy}>
              Restore
            </button>
          ) : (
            <>
              {lesson.status === "proposed" && (
                <button type="button" className="pd-btn pd-btn--primary" onClick={() => onDecide("kept")} disabled={busy}>
                  Keep
                </button>
              )}
              <button type="button" className="pd-btn lrn-remove" onClick={() => onDecide("removed")} disabled={busy}>
                Remove
              </button>
            </>
          )}
        </div>
      )}
    </li>
  );
}
