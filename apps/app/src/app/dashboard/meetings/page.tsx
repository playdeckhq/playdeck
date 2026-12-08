"use client";

import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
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
import { apiGet } from "@/lib/api";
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

interface CalendarEvent {
  title: string;
  start: string;
  end: string;
  all_day: boolean;
}

type Upcoming = { state: "loading" } | { state: "unavailable" } | { state: "ready"; events: CalendarEvent[] };

const UPCOMING_DAYS = 7;

/** The owner's own Google Calendar for the coming week. Null-free: a failed read says so instead of a clear week. */
function useUpcomingEvents(): Upcoming {
  const [upcoming, setUpcoming] = useState<Upcoming>({ state: "loading" });
  useEffect(() => {
    let live = true;
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    apiGet<{ available: boolean; events: CalendarEvent[] }>(
      `/api/connections/calendar/today?tz=${encodeURIComponent(zone)}&days=${UPCOMING_DAYS}`,
    )
      .then((answer) => {
        if (live) setUpcoming(answer.available ? { state: "ready", events: answer.events } : { state: "unavailable" });
      })
      .catch((reason: unknown) => {
        console.warn("Calendar: the coming week did not load.", reason);
        if (live) setUpcoming({ state: "unavailable" });
      });
    return () => {
      live = false;
    };
  }, []);
  return upcoming;
}

function dayLabel(start: string): string {
  // An all-day event's start is a bare date, which Date reads as UTC midnight; noon keeps it on the right day.
  const at = new Date(start.includes("T") ? start : `${start}T12:00:00`);
  const today = new Date();
  const tomorrow = new Date(today);
  tomorrow.setDate(today.getDate() + 1);
  if (at.toDateString() === today.toDateString()) return "Today";
  if (at.toDateString() === tomorrow.toDateString()) return "Tomorrow";
  return at.toLocaleDateString([], { weekday: "long", day: "numeric", month: "short" });
}

function timeOf(event: CalendarEvent): string {
  if (event.all_day) return "All day";
  const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return `${clock(event.start)} – ${clock(event.end)}`;
}

function UpcomingEvents({ upcoming }: { upcoming: Upcoming }) {
  if (upcoming.state === "loading") {
    return (
      <section className="cal-upcoming" aria-label="Loading your calendar">
        <h2 className="meetings-column-head">On your calendar</h2>
        <div className="meetings-skeleton">
          <span />
        </div>
      </section>
    );
  }
  if (upcoming.state === "unavailable") {
    return (
      <section className="cal-upcoming">
        <h2 className="meetings-column-head">On your calendar</h2>
        <p className="cal-upcoming-note">
          Your Google Calendar could not be read. <Link href="/dashboard/vault">Check it in the Vault</Link>.
        </p>
      </section>
    );
  }
  const days = new Map<string, CalendarEvent[]>();
  for (const event of upcoming.events) {
    const label = dayLabel(event.start);
    days.set(label, [...(days.get(label) ?? []), event]);
  }
  return (
    <section className="cal-upcoming">
      <h2 className="meetings-column-head">
        On your calendar
        <span>{upcoming.events.length}</span>
      </h2>
      {upcoming.events.length === 0 ? (
        <p className="cal-upcoming-note">Nothing on your calendar for the next {UPCOMING_DAYS} days.</p>
      ) : (
        <div className="cal-upcoming-days">
          {[...days].map(([label, events]) => (
            <div key={label} className="cal-upcoming-day">
              <h3>{label}</h3>
              <ul>
                {events.map((event) => (
                  <li key={`${event.start}-${event.title}`}>
                    <time dateTime={event.start}>{timeOf(event)}</time>
                    <span>{event.title || "Busy"}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export default function MeetingsPage() {
  const { activity, counts, loading, error, refresh } = useDashboardActivity();
  const upcoming = useUpcomingEvents();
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

      <UpcomingEvents upcoming={upcoming} />

      {loading ? (
        <div className="meetings-skeleton" aria-label="Loading meetings">
          <span />
          <span />
        </div>
      ) : counts.meetingsTotal === 0 ? (
        <section className="meetings-empty">
          <AgentFigure scene="calendar" />
          <h2>No proposals from other agents.</h2>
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
