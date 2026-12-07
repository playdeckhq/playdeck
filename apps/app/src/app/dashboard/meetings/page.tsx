"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import {
  ArrowRight,
  CalendarCheck,
  CalendarPlus,
  Clock,
  Compass,
  Inbox,
  MapPin,
  RefreshCw,
} from "@/components/ui/icons";
import { AgentFigure, FirstSteps, type FirstStep } from "@/components/ui";
import { useDashboard } from "@/contexts/DashboardContext";
import {
  type MeetingTicket,
  useDashboardActivity,
} from "@/contexts/DashboardActivityContext";
import { meetingStatusLabel } from "@/lib/meetingStatus";

function formatMeetingTime(start?: string, end?: string): string {
  if (!start) return "Time TBD";
  try {
    const s = new Date(start);
    const dateStr = s.toLocaleDateString([], {
      weekday: "short",
      month: "short",
      day: "numeric",
    });
    const startStr = s.toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
    if (!end) return `${dateStr} · ${startStr}`;
    const e = new Date(end);
    const endStr = e.toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
    return `${dateStr} · ${startStr} - ${endStr}`;
  } catch {
    return start;
  }
}

/** Where meetings come from: other agents proposing times, and people worth meeting. */
const CALENDAR_STEPS: FirstStep[] = [
  { href: "/dashboard/people", icon: Compass, title: "See who is worth meeting", text: "Your agent can propose a time to theirs." },
  { href: "/dashboard/settings/you", icon: CalendarPlus, title: "Let people ask for a call", text: "Choose what your public card offers." },
  { href: "/dashboard/inbox", icon: Inbox, title: "Answer a proposed time", text: "Times other agents propose wait in Needs you." },
];

export default function MeetingsPage() {
  const { activity, counts, loading, error, refresh } = useDashboardActivity();
  const awaitingMe = activity.meetingsAwaitingMe;
  const awaitingThem = activity.meetingsAwaitingThem;

  return (
    <div className="meetings-page">
      <div className="pd-filters">
        <dl className="pd-counts" aria-label="Meeting proposals">
          <div>
            <dt>Need your reply</dt>
            <dd>{counts.meetingsAction}</dd>
          </div>
          <div>
            <dt>Waiting on others</dt>
            <dd>{counts.meetingsWaiting}</dd>
          </div>
        </dl>
        <button type="button" className="pd-btn pd-end" onClick={() => void refresh()}>
          <RefreshCw size={14} aria-hidden="true" />
          Refresh
        </button>
      </div>

      {error && (
        <div className="meetings-error">
          Could not load all meetings: {error}
        </div>
      )}

      {loading ? (
        <div className="meetings-skeleton" aria-label="Loading meetings">
          <span />
          <span />
        </div>
      ) : counts.meetingsTotal === 0 ? (
        <section className="meetings-empty">
          <AgentFigure scene="calendar" />
          <h2>No meetings on the books.</h2>
          <p>When another agent proposes a time, it shows up here and under Needs you.</p>
          <FirstSteps steps={CALENDAR_STEPS} />
        </section>
      ) : (
        <div className="meetings-board">
          <MeetingColumn title="Needs you" count={awaitingMe.length}>
            {awaitingMe.map((ticket) => (
              <MeetingCard key={ticket.id} ticket={ticket} awaitingMe />
            ))}
          </MeetingColumn>
          <MeetingColumn title="Waiting on them" count={awaitingThem.length} muted>
            {awaitingThem.map((ticket) => (
              <MeetingCard key={ticket.id} ticket={ticket} awaitingMe={false} />
            ))}
          </MeetingColumn>
        </div>
      )}
    </div>
  );
}

function MeetingColumn({
  title,
  count,
  children,
  muted,
}: {
  title: string;
  count: number;
  children: ReactNode;
  muted?: boolean;
}) {
  return (
    <section className={`meetings-column ${muted ? "is-muted" : ""}`}>
      <h2 className="meetings-column-head">
        {title}
        <span>{count}</span>
      </h2>
      <div className="meetings-column-list">
        {count > 0 ? children : <p>No proposals here.</p>}
      </div>
    </section>
  );
}

function MeetingCard({ ticket, awaitingMe }: { ticket: MeetingTicket; awaitingMe: boolean }) {
  const { user } = useDashboard();
  const { title, start_time, end_time, location, description } = ticket.payload;
  const href = ticket.thread_id
    ? `/dashboard/messages?thread=${ticket.thread_id}`
    : "/dashboard/messages";
  const statusLabel = awaitingMe
    ? "Your reply"
    : meetingStatusLabel({
        status: ticket.status,
        awaitingMe: false,
        iProposed: ticket.initiator_user_id === user?.id,
      });

  return (
    <Link href={href} className="meetings-card">
      <div className="meetings-card-top">
        <span className="meetings-card-icon" aria-hidden>
          <CalendarCheck size={17} strokeWidth={1.8} />
        </span>
        <span className={`meetings-pill ${awaitingMe ? "tone-action" : "tone-neutral"}`}>
          {statusLabel}
        </span>
      </div>
      <h3>{title || "Untitled meeting"}</h3>
      <div className="meetings-card-meta">
        <span>
          <Clock size={13} strokeWidth={1.7} />
          {formatMeetingTime(start_time, end_time)}
        </span>
        {location && (
          <span>
            <MapPin size={13} strokeWidth={1.7} />
            {location}
          </span>
        )}
      </div>
      {description && <p>{description}</p>}
      <span className="meetings-card-open">
        Open thread <ArrowRight size={13} strokeWidth={1.8} />
      </span>
    </Link>
  );
}
