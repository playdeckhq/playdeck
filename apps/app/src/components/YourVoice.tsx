"use client";

import { useEffect, useState } from "react";
import { PenLine } from "@/components/ui/icons";

import { useDashboard } from "@/contexts/DashboardContext";
import { apiGet } from "@/lib/api";
import { messageOf } from "@/lib/concordium";
import { WaitLine } from "@/components/ui/DotGrid";

interface VoiceStats {
  drafts_approved_unchanged: number;
  drafts_edited: number;
  /** The share of words changed across approved drafts, 0 to 1. */
  mean_edit_ratio: number;
}

interface Voice {
  /** One habit per line, each starting "- ". */
  card: string;
  stats: VoiceStats;
}

type Loaded = { voice: Voice; error: null } | { voice: null; error: string };

/** How the persona writes in its owner's name, and how often the owner sends its drafts as written. */
export default function YourVoice() {
  const { user } = useDashboard();
  const userId = user?.id;
  const [loaded, setLoaded] = useState<Loaded | null>(null);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    apiGet<Voice>("/api/voice/", { noCache: true })
      .then((voice) => {
        if (!cancelled) setLoaded({ voice, error: null });
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        console.error("Loading your voice failed", cause);
        setLoaded({ voice: null, error: messageOf(cause) });
      });
    return () => {
      cancelled = true;
    };
  }, [userId]);

  const habits = (loaded?.voice?.card ?? "")
    .split("\n")
    .map((line) => line.replace(/^- /, "").trim())
    .filter(Boolean);
  const stats = loaded?.voice?.stats;
  const approved = stats ? stats.drafts_approved_unchanged + stats.drafts_edited : 0;

  return (
    <section className="vc-voice" aria-labelledby="vc-voice-title" aria-busy={loaded === null}>
      <div className="sm-seal">
        <span className="sm-seal-ico" aria-hidden="true">
          <PenLine size={16} />
        </span>
        <div>
          <b id="vc-voice-title">Your voice</b>
          <small>
            How your agent writes mail, posts and messages in your name. It learns from every edit you approve.
          </small>
        </div>
      </div>

      {loaded === null ? (
        <WaitLine className="sm-none" label="Loading" />
      ) : loaded.error !== null ? (
        <p className="sm-error" role="alert">
          Your voice did not load. {loaded.error}
        </p>
      ) : (
        <>
          {stats && approved > 0 && (
            <div className="sm-bar">
              <dl className="pd-counts">
                <div>
                  <dt>Sent as written</dt>
                  <dd>{stats.drafts_approved_unchanged}</dd>
                </div>
                <div>
                  <dt>Edited by you</dt>
                  <dd>{stats.drafts_edited}</dd>
                </div>
                <div>
                  <dt>Words changed, on average</dt>
                  <dd>{Math.round(stats.mean_edit_ratio * 100)}%</dd>
                </div>
              </dl>
            </div>
          )}
          {habits.length > 0 ? (
            <ul className="sm-list">
              {habits.map((habit) => (
                <li key={habit} className="sm-row">
                  <div className="sm-main">
                    <p className="sm-fact">{habit}</p>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="sm-none">
              Nothing learned yet. Chat with your agent, or approve a mail or post it drafted, editing it as you
              like, and what it learns about how you write shows up here.
            </p>
          )}
        </>
      )}
    </section>
  );
}
