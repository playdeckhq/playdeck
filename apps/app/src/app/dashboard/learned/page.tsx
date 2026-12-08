"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Inbox, ShieldCheck, Sun } from "@/components/ui/icons";
import { AgentFigure, FirstSteps, type FirstStep } from "@/components/ui";

import CorrectFact from "@/components/learned/CorrectFact";
import FactSource, { dayOf } from "@/components/learned/FactSource";
import LessonRow from "@/components/learned/LessonRow";
import VerifyPanel from "@/components/learned/VerifyPanel";
import WeekStrip from "@/components/learned/WeekStrip";
import { useDashboard } from "@/contexts/DashboardContext";
import { apiDelete, invalidate } from "@/lib/api";
import { messageOf } from "@/lib/concordium";
import { decideLesson, getWeek, type LearnedFact, type Lesson, type Week } from "@/lib/learned";

type LoadedWeek = Extract<Week, { available: true }>;

const RANGE = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "long" });

function rangeOf(since: string, until: string): string {
  return `${RANGE.format(new Date(since))} to ${RANGE.format(new Date(until))}`;
}

function isSince(iso: string | null, since: string): boolean {
  return iso !== null && new Date(iso).getTime() >= new Date(since).getTime();
}

/** /dashboard/learned: what the persona learned from its owner in the last seven days, and the owner's say over it. */
/** The two ways it learns, as the empty week says. */
const LEARN_STEPS: FirstStep[] = [
  { href: "/dashboard/chat", icon: Sun, title: "Tell me about yourself", text: "In Today, in your own words." },
  { href: "/dashboard/inbox", icon: Inbox, title: "Edit a draft before you approve it", text: "I learn how you would have said it." },
];

export default function LearnedPage() {
  const { user } = useDashboard();
  const userId = user?.id;

  const [week, setWeek] = useState<Week | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [turn, setTurn] = useState(0);
  const [busyLesson, setBusyLesson] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  // Facts forgotten on this visit, hidden at once and shown again if the API says no.
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set());
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    getWeek()
      .then((loaded) => {
        if (cancelled) return;
        setWeek(loaded);
        setLoadError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        console.error("Loading what was learned failed", cause);
        setLoadError(messageOf(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [userId, turn]);

  function replaceLesson(updated: Lesson) {
    setWeek((current) =>
      current?.available
        ? { ...current, lessons: current.lessons.map((lesson) => (lesson.id === updated.id ? updated : lesson)) }
        : current,
    );
  }

  async function decide(lesson: Lesson, status: "kept" | "removed") {
    if (!lesson.id) return;
    setBusyLesson(lesson.id);
    setNotice(null);
    try {
      replaceLesson(await decideLesson(lesson.id, status));
    } catch (cause) {
      console.error("Deciding a lesson failed", cause);
      setNotice(`That lesson was not changed. ${messageOf(cause)}`);
    } finally {
      setBusyLesson(null);
    }
  }

  function corrected(old: LearnedFact, fact: LearnedFact) {
    setEditing(null);
    setWeek((current) => {
      if (!current?.available) return current;
      const now = new Date().toISOString();
      return {
        ...current,
        facts: {
          new: [fact, ...current.facts.new.filter((item) => item.id !== old.id)],
          corrected: [
            {
              id: old.id,
              fact: old.fact,
              sha256: old.sha256,
              replaced_with: fact.fact,
              replaced_by: fact.id,
              valid_from: old.created_at,
              valid_to: now,
              source: old.source,
              source_excerpt: old.source_excerpt,
            },
            ...current.facts.corrected,
          ],
        },
        counts: { ...current.counts, facts_corrected: current.counts.facts_corrected + 1 },
      };
    });
  }

  async function forget(fact: LearnedFact) {
    setNotice(null);
    setGone((current) => new Set(current).add(fact.id));
    try {
      await apiDelete(`/api/memory/${encodeURIComponent(fact.id)}`);
      invalidate("/api/memory/");
    } catch (cause) {
      console.error("Forgetting a fact failed", cause);
      setGone((current) => {
        const next = new Set(current);
        next.delete(fact.id);
        return next;
      });
      setNotice(`That fact was not forgotten. ${messageOf(cause)}`);
    }
  }

  if (week === null) {
    return (
      <div className="lrn-page">
        <div className="lrn-main">
          {loadError ? (
            <p className="lrn-error" role="alert">
              What I learned did not load. {loadError}
              <button type="button" className="pd-btn" onClick={() => setTurn((value) => value + 1)}>
                Try again
              </button>
            </p>
          ) : (
            <LoadingWeek />
          )}
        </div>
      </div>
    );
  }

  if (!week.available) {
    return (
      <div className="lrn-page">
        <div className="lrn-main">
          <Header since={week.since} until={week.until} />
          <div className="lrn-off">
            <AgentFigure scene="learned" className="lrn-figure" />
            <p className="lrn-none">
              {week.wiped
                ? "Memory is off since you wiped your agent in the vault. I keep nothing new and open nothing I kept until the vault holds a key for you again."
                : "Memory is not switched on for this server. When it is, what I learn from your edits and chats shows up here, encrypted with your key."}
            </p>
          </div>
        </div>
      </div>
    );
  }

  const loaded: LoadedWeek = week;
  const active = loaded.lessons.filter((lesson) => lesson.status !== "removed");
  const removed = loaded.lessons.filter((lesson) => lesson.status === "removed");
  const facts = loaded.facts.new.filter((fact) => !gone.has(fact.id));
  const forgotten = gone.size;
  const counts = { ...loaded.counts, facts_forgotten: loaded.counts.facts_forgotten + forgotten };
  const quiet = active.length === 0 && facts.length === 0 && loaded.facts.corrected.length === 0;

  return (
    <div className="lrn-page">
      <div className="lrn-main">
        <Header since={loaded.since} until={loaded.until} />
        <WeekStrip until={loaded.until} timeline={loaded.timeline} counts={counts} />

        {notice && (
          <p className="lrn-error" role="alert">
            {notice}
          </p>
        )}

        {quiet && (
          <section className="lrn-quiet">
            <AgentFigure scene="learned" />
            <p className="lrn-none">
              Nothing new this week. Edit a draft before you approve it, or tell me about yourself in chat, and what
              I learn shows up here for you to keep, correct or remove.
            </p>
            <FirstSteps steps={LEARN_STEPS} />
          </section>
        )}

        {active.length > 0 && (
          <section className="lrn-section" aria-labelledby="lrn-write">
            <div className="lrn-section-head">
              <h2 id="lrn-write">How you write</h2>
              <p>Taken from the edits you made to my drafts before approving them.</p>
            </div>
            {!loaded.lessons_ready && (
              <p className="lrn-hint">Keep and Remove arrive once this server stores lessons. Until then I use all of these.</p>
            )}
            <ul className="lrn-list">
              {active.map((lesson) => (
                <LessonRow
                  key={lesson.id ?? lesson.rule}
                  lesson={lesson}
                  isNew={isSince(lesson.first_seen, loaded.since)}
                  canDecide={loaded.lessons_ready && lesson.id !== null}
                  busy={busyLesson === lesson.id}
                  onDecide={(status) => void decide(lesson, status)}
                />
              ))}
            </ul>
            <p className="lrn-promise">
              <ShieldCheck size={14} aria-hidden="true" />
              Lessons change only how I word things. They cannot give me a new tool, reach a new app or send anything
              on their own.
            </p>
          </section>
        )}

        {facts.length > 0 && (
          <section className="lrn-section" aria-labelledby="lrn-know">
            <div className="lrn-section-head">
              <h2 id="lrn-know">What I know about you</h2>
              <p>New this week, each with the words it came from.</p>
            </div>
            <ul className="lrn-list">
              {facts.map((fact) => (
                <li key={fact.id} className="lrn-row lrn-fact">
                  <div className="lrn-row-main">
                    {editing === fact.id ? (
                      <CorrectFact
                        id={fact.id}
                        fact={fact.fact}
                        onCorrected={(next) => corrected(fact, next)}
                        onCancel={() => setEditing(null)}
                      />
                    ) : (
                      <>
                        <p className="lrn-fact-text">{fact.fact}</p>
                        <FactSource source={fact.source} excerpt={fact.source_excerpt} at={fact.created_at} />
                      </>
                    )}
                  </div>
                  {editing !== fact.id && (
                    <div className="lrn-actions">
                      <button type="button" className="pd-btn" onClick={() => setEditing(fact.id)}>
                        Correct
                      </button>
                      <button type="button" className="pd-btn lrn-remove" onClick={() => void forget(fact)}>
                        Forget
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}

        {loaded.facts.corrected.length > 0 && (
          <section className="lrn-section" aria-labelledby="lrn-fixed">
            <div className="lrn-section-head">
              <h2 id="lrn-fixed">Corrected by you</h2>
              <p>The old version is kept, marked as replaced, so you can see what I believed before.</p>
            </div>
            <ul className="lrn-list">
              {loaded.facts.corrected.map((row) => (
                <li key={row.id} className="lrn-row lrn-replaced">
                  <div className="lrn-row-main">
                    <p className="lrn-fact-text">
                      <del>{row.fact}</del>
                      <span className="sr-only">replaced by</span>
                      <ins>{row.replaced_with}</ins>
                    </p>
                    <span className="lrn-meta">Replaced {dayOf(row.valid_to)}</span>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        {removed.length > 0 && (
          <details className="lrn-removed">
            <summary>
              Removed lessons <span>{removed.length}</span>
            </summary>
            <ul className="lrn-list">
              {removed.map((lesson) => (
                <LessonRow
                  key={lesson.id ?? lesson.rule}
                  lesson={lesson}
                  isNew={false}
                  canDecide={loaded.lessons_ready && lesson.id !== null}
                  busy={busyLesson === lesson.id}
                  onDecide={(status) => void decide(lesson, status)}
                />
              ))}
            </ul>
          </details>
        )}

        <p className="lrn-foot">
          Every change here leaves a receipt. <Link href="/dashboard/receipts">See receipts</Link> or{" "}
          <Link href="/dashboard/settings/memory">open all of your memory</Link>.
        </p>
      </div>
      <VerifyPanel sealing={loaded.sealing} />
    </div>
  );
}

function Header({ since, until }: { since: string; until: string }) {
  return (
    <header className="lrn-hero">
      <h1>What I learned from you this week</h1>
      <p>
        <time dateTime={since}>{rangeOf(since, until)}</time>. Every lesson and fact is encrypted, and yours to keep,
        correct or remove.
      </p>
    </header>
  );
}

function LoadingWeek() {
  return (
    <div aria-busy="true" aria-label="Loading what I learned">
      <span className="sm-bone lrn-bone-title" />
      <span className="sm-bone lrn-bone-line" />
      <div className="lrn-bone-strip">
        {Array.from({ length: 7 }, (_, index) => (
          <span key={index} className="sm-bone" />
        ))}
      </div>
    </div>
  );
}
