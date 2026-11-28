"use client";

import { useEffect, useState } from "react";
import { DotGrid } from "./DotGrid";
import { Monogram } from "./Monogram";
import { Ticks } from "./Ticks";

export type BootStage =
  | "signin"
  | "persona"
  | "accounts"
  | "ready";

/** "new" when the person may not have a persona yet, so nothing on the screen promises one. */
export type BootAudience = "returning" | "new";

const STAGES: Record<BootAudience, { key: BootStage; label: string }[]> = {
  returning: [
    { key: "signin",   label: "Signing you in" },
    { key: "persona",  label: "Loading your replica" },
    { key: "accounts", label: "Checking your connected apps" },
    { key: "ready",    label: "Opening your dashboard" },
  ],
  new: [
    { key: "signin",   label: "Signing you in" },
    { key: "persona",  label: "Getting your private space ready" },
    { key: "accounts", label: "Checking your connected apps" },
    { key: "ready",    label: "Almost there" },
  ],
};

const TITLES: Record<BootAudience, string> = {
  returning: "Opening Playdeck",
  new: "Setting up Playdeck",
};

// What the person gets, told while they wait, so the wait explains the product instead of the servers.
const TIPS = [
  "Your replica shares only what you open. Everything else stays sealed.",
  "Nothing leaves without your yes, until you make a rule that says otherwise.",
  "Every act it takes leaves a receipt you can check.",
  "People and other agents can ask it about you, by your rules.",
];

// A quick load should not flash a card that is gone a moment later.
const CARD_AFTER_MS = 700;
const TIP_EVERY_MS = 4000;
// Six ticks a step: the four steps make the full row of twenty-four.
const TICKS_PER_STAGE = 6;

interface BootLoaderProps {
  /** Current stage. The component lights all stages up to and including this. */
  stage: BootStage;
  audience?: BootAudience;
}

/**
 * The app's shape in skeleton, with a card that names the real step it is on.
 * Each stage corresponds to one loading boundary inside DashboardContext
 * (auth, persona fetch, connections fetch, done).
 */
export function BootLoader({ stage, audience = "returning" }: BootLoaderProps) {
  const stages = STAGES[audience];
  const activeIdx = Math.max(0, stages.findIndex((s) => s.key === stage));
  const label = stages[activeIdx]?.label ?? "Loading";
  const [isCardShown, setCardShown] = useState(false);
  const [tip, setTip] = useState(0);
  useEffect(() => {
    const showCard = window.setTimeout(() => setCardShown(true), CARD_AFTER_MS);
    const nextTip = window.setInterval(() => setTip((i) => (i + 1) % TIPS.length), TIP_EVERY_MS);
    return () => {
      window.clearTimeout(showCard);
      window.clearInterval(nextTip);
    };
  }, []);
  // Half way into the current step rather than at its end, so the row still has somewhere to go while it waits.
  const ticksDone = activeIdx * TICKS_PER_STAGE + TICKS_PER_STAGE / 2;
  return (
    <div className="boot-loader-v2" role="status" aria-live="polite" aria-label={label}>
      <div className="boot-app-frame">
        <aside className="boot-sidebar-skel">
          <div className="boot-brand-skel">
            <Monogram size="sm" />
            <span className="boot-skel-line boot-skel-brand" />
          </div>
          <span className="boot-skel-input" />
          <div className="boot-nav-skel">
            {Array.from({ length: 6 }).map((_, i) => (
              <span key={i} className="boot-skel-nav-row">
                <span />
                <i />
              </span>
            ))}
          </div>
        </aside>
        <main className="boot-main-skel">
          <div className="boot-top-skel">
            <span className="boot-skel-line boot-skel-title" />
            <span className="boot-skel-pill" />
          </div>
          <div className="boot-card-skel boot-card-wide" />
          <div className="boot-grid-skel">
            {Array.from({ length: 4 }).map((_, i) => (
              <span key={i} className="boot-card-skel" />
            ))}
          </div>
        </main>
      </div>
      <span className="sr-only">{label}</span>
      {isCardShown && (
        <section className="boot-card pd-look" aria-hidden="true">
          <header className="boot-card-head">
            <Monogram size="md" />
            <strong>{TITLES[audience]}</strong>
          </header>
          <Ticks className="boot-card-ticks" done={ticksDone} total={stages.length * TICKS_PER_STAGE} isRunning />
          <ol className="boot-card-steps">
            {stages.map((s, i) => (
              <li key={s.key} className={i < activeIdx ? "is-done" : i === activeIdx ? "is-now" : "is-next"}>
                {i === activeIdx ? <DotGrid /> : <span className="boot-card-mark" />}
                {s.label}
              </li>
            ))}
          </ol>
          <p className="boot-card-tip" key={tip}>{TIPS[tip]}</p>
        </section>
      )}
    </div>
  );
}
