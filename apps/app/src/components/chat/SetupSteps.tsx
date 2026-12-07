"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Check } from "@/components/ui/icons";

import { useDashboard } from "@/contexts/DashboardContext";
import { CHAIN_UI } from "@/lib/chainUi";
import { apiGet } from "@/lib/api";
import { connectGoogleCalendarFrom } from "@/lib/connect-start";
import { startGuidedTour } from "@/lib/tour";

export interface ConnectionsAnswer {
  connections?: Record<string, { connected?: boolean; scopes?: string } | undefined>;
  set_up?: Record<string, boolean>;
}

/**
 * Whether the owner's calendar is connected: Google, with the calendar permission, which is how the Apps page
 * (dashboard/vault) and lib/connected-apps.ts count it. The calendar step below and the calendar hint on Today's
 * "Schedule a meeting" card both ask this, so one cannot say "Done" while the other says "Connect your calendar".
 */
export function calendarConnected(answer: ConnectionsAnswer): boolean {
  const google = answer.connections?.google;
  return google?.connected === true && (google.scopes ?? "").includes("calendar");
}

interface BriefAnswer {
  content?: string;
}

interface Step {
  key: string;
  title: string;
  detail: string;
  /** Null while the answer is not in yet. */
  done: boolean | null;
  /** Where the step is done. Absent when there is nothing the person can do about it here. */
  href?: string;
  /** Done in place instead of on another page. Wins over `href`. */
  onAct?: () => void;
  action?: string;
}

/**
 * What is still open before a new persona can do real work, shown on the empty Today screen.
 *
 * Three things decide that: somebody verified stands behind it, it can reach the person's calendar, and it has been
 * told how to act. Each line says where it stands and links to the one place it is done. The block goes away once
 * all three are done, and it never shows a step as open before the answer has arrived.
 */
export default function SetupSteps() {
  const { user, ownerVerified } = useDashboard();
  const [apps, setApps] = useState<ConnectionsAnswer | null>(null);
  const [playbookWritten, setPlaybookWritten] = useState<boolean | null>(null);
  const [connecting, setConnecting] = useState(false);

  useEffect(() => {
    if (!user?.id) return;
    let cancelled = false;
    // Either answer may fail on its own. A step whose answer is missing stays unknown and the others still show.
    apiGet<ConnectionsAnswer>("/api/connections/")
      .then((answer) => {
        if (!cancelled) setApps(answer);
      })
      .catch((error: unknown) => {
        console.warn("Setup steps: the app connections did not load.", error);
      });
    apiGet<BriefAnswer>(`/api/persona/${user.id}/brief`)
      .then((answer) => {
        if (!cancelled) setPlaybookWritten((answer.content ?? "").trim().length > 0);
      })
      .catch((error: unknown) => {
        console.warn("Setup steps: the playbook did not load.", error);
      });
    return () => {
      cancelled = true;
    };
  }, [user?.id]);

  const anyAppOffered = apps ? Object.values(apps.set_up ?? {}).some(Boolean) : null;

  const steps: Step[] = [
    ...(CHAIN_UI
      ? [
          {
            key: "owner",
            title: "Show that you stand behind it",
            detail: "Other people’s agents turn away an agent with no verified owner.",
            done: ownerVerified,
            href: "/dashboard/settings/identity",
            action: "Verify",
          },
        ]
      : []),
    anyAppOffered === false
      ? {
          key: "apps",
          title: "Connect your calendar or mail",
          detail: "Apps are not switched on for this server yet. Nothing to do here for now.",
          done: false,
        }
      : {
          key: "apps",
          title: "Connect your calendar",
          detail: "Then it can find times and book for you. It asks before it books.",
          done: apps ? calendarConnected(apps) : null,
          href: "/dashboard/vault",
          // Google's own page opens straight away and comes back here: no stop on the Apps page on the way.
          onAct: apps?.set_up?.google
            ? () => {
                setConnecting(true);
                connectGoogleCalendarFrom(window.location.pathname).catch((error: unknown) => {
                  console.warn("Setup steps: connecting the calendar did not start.", error);
                  setConnecting(false);
                });
              }
            : undefined,
          action: "Connect",
        },
    {
      key: "playbook",
      title: "Tell it how to act for you",
      detail: "A few lines on what you want and what it must never do.",
      done: playbookWritten,
      href: "/dashboard/brief",
      action: "Write",
    },
  ];

  const known = steps.filter((step) => step.done !== null);
  // Nothing is said until every answer is in, so the block never flashes a step that is already done.
  if (known.length < steps.length) return null;
  const open = steps.filter((step) => step.done === false);
  if (open.length === 0) return null;

  return (
    <section className="setup-steps" aria-label="Getting your agent ready">
      <p className="setup-steps-head">
        <b>{steps.length - open.length} of {steps.length} done</b>
        <span>to get your agent ready</span>
        <button type="button" className="setup-steps-tour" onClick={startGuidedTour}>
          Show me around
        </button>
      </p>
      <ol>
        {steps.map((step) => (
          <li key={step.key} className={step.done ? "is-done" : undefined}>
            <span className="setup-steps-mark" aria-hidden="true">
              {step.done && <Check size={12} strokeWidth={2.5} />}
            </span>
            <span className="setup-steps-words">
              <b>{step.title}</b>
              {!step.done && <span>{step.detail}</span>}
            </span>
            {step.done ? (
              <span className="setup-steps-state">Done</span>
            ) : step.onAct ? (
              <button type="button" className="pd-btn" onClick={step.onAct} disabled={connecting}>
                {connecting ? "Opening…" : step.action}
              </button>
            ) : step.href ? (
              <Link className="pd-btn" href={step.href}>
                {step.action}
              </Link>
            ) : (
              <span className="setup-steps-state">Not yet</span>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}
