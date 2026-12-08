"use client";

import { useEffect, useMemo, useState } from "react";

import { PLATFORM_NAMES, SAMPLE_CREATORS, SAMPLE_TRACKING } from "@/lib/creators";

import { avatarSrc, rankedCreators } from "./parts";
import styles from "./creators.module.css";

interface Step {
  line: string;
  /** A creator this step finishes scoring, shown in the list on the right. */
  adds?: string;
  wait: number;
}

function stepsOf(): Step[] {
  const ranked = rankedCreators();
  const platforms = [...new Set(SAMPLE_CREATORS.map((creator) => creator.platform))];
  return [
    { line: `Looking for creators in "${SAMPLE_TRACKING.topic}"`, wait: 900 },
    ...platforms.map((platform) => ({
      line: `Searching ${PLATFORM_NAMES[platform]}: ${SAMPLE_CREATORS.filter((c) => c.platform === platform).length} found`,
      wait: 700,
    })),
    ...ranked.map(({ creator, score }) => ({
      line: `Reading ${creator.handle}: last ${creator.posts.length} posts, score ${score.total}`,
      adds: creator.id,
      wait: 650,
    })),
    { line: `Done. Best fit: ${ranked[0].creator.name}`, wait: 0 },
  ];
}

/**
 * The agent's computer working through a search, played from the sample. It is labelled as a sample run: no real
 * search happens here.
 */
export function SampleRun({ onClose }: { onClose: () => void }) {
  const steps = useMemo(() => stepsOf(), []);
  const ranked = useMemo(() => rankedCreators(), []);
  const [shown, setShown] = useState(1);

  // Steps come in one by one on a timer: the browser's clock is the outside thing this follows.
  useEffect(() => {
    if (shown >= steps.length) return;
    const timer = window.setTimeout(() => setShown((count) => count + 1), steps[shown - 1].wait);
    return () => window.clearTimeout(timer);
  }, [shown, steps]);

  const visible = steps.slice(0, shown);
  const added = new Set(visible.flatMap((step) => (step.adds ? [step.adds] : [])));
  const done = shown >= steps.length;

  return (
    <section className={styles.screen} aria-label="Your agent's computer, sample run" aria-live="polite">
      <div className={styles.screenBar}>
        <b>Creators</b>
        <span>on your agent&apos;s computer · sample run</span>
        <button type="button" className={styles.screenClose} onClick={onClose}>
          Close
        </button>
      </div>
      <div className={styles.screenBody}>
        <ol className={styles.log}>
          {visible.map((step, index) => (
            <li key={step.line} data-done={done && index === steps.length - 1}>
              {step.line}
            </li>
          ))}
        </ol>
        <div className={styles.found}>
          <span className={styles.foundTitle}>Scored so far</span>
          <ol>
            {ranked
              .filter(({ creator }) => added.has(creator.id))
              .map(({ creator, score }) => (
                <li key={creator.id}>
                  <img src={avatarSrc(creator.avatar)} alt="" width={26} height={26} />
                  {creator.name}
                  <b>{score.total}</b>
                </li>
              ))}
          </ol>
        </div>
      </div>
    </section>
  );
}
