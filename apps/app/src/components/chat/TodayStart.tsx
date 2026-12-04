"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { CalendarDays } from "lucide-react";
import { Avatar } from "@/components/ui";
import { useDashboard } from "@/contexts/DashboardContext";
import { useDashboardActivity } from "@/contexts/DashboardActivityContext";
import { apiGet } from "@/lib/api";
import { getReceipts, wordsFor } from "@/lib/receipts";
import { QUICK_PROMPTS, type QuickPrompt } from "./quickPrompts";
import SetupSteps, { calendarConnected, type ConnectionsAnswer } from "./SetupSteps";

interface CalendarEvent {
  title: string;
  start: string;
  all_day: boolean;
}

interface Day {
  /** Null when the calendar cannot be read (not connected, or the read failed): nothing is said about it then. */
  events: CalendarEvent[] | null;
  /** Whether the calendar is connected, whatever became of today's events. Null when that could not be read. */
  calendarConnected: boolean | null;
  /** What it settled alone under the owner's rules in the last day, refusals included. */
  handled: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const SHOWN_EVENTS = 3;

function greeting(hour: number): string {
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

const timeOf = (event: CalendarEvent) =>
  event.all_day ? "All day" : new Date(event.start).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

function useDay(userId: string | undefined): Day | null {
  const [day, setDay] = useState<Day | null>(null);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    // Either read may fail on its own. A failed one is left out of what is said, never reported as an empty day.
    const events = apiGet<{ available: boolean; events: CalendarEvent[] }>(
      `/api/connections/calendar/today?tz=${encodeURIComponent(zone)}`,
    )
      .then((answer) => (answer.available ? answer.events : null))
      .catch((error: unknown) => {
        console.warn("Today: the calendar did not load.", error);
        return null;
      });
    const handled = getReceipts(userId)
      .then((answer) => {
        if (!answer.available) return 0;
        const since = Date.now() - DAY_MS;
        return answer.receipts.filter((r) => Date.parse(r.at) >= since && wordsFor(r).group !== "you").length;
      })
      .catch((error: unknown) => {
        console.warn("Today: the receipts did not load.", error);
        return 0;
      });
    // The same read as the setup steps make, so the shared GET cache answers both with one request.
    const connected = apiGet<ConnectionsAnswer>("/api/connections/")
      .then(calendarConnected)
      .catch((error: unknown) => {
        console.warn("Today: the app connections did not load.", error);
        return null;
      });
    void Promise.all([events, handled, connected]).then(([readEvents, readHandled, readConnected]) => {
      if (!cancelled) setDay({ events: readEvents, handled: readHandled, calendarConnected: readConnected });
    });
    return () => {
      cancelled = true;
    };
  }, [userId]);

  return day;
}

/**
 * The persona's first turn on Today, said in the same shape as its other messages and built from the owner's own
 * day: today's calendar, what it settled alone since yesterday, and what waits for the owner. Then four things to
 * hand it, and what is still open in the setup. A part whose answer could not be read is left out.
 */
export default function TodayStart({
  faceSrc,
  firstName,
  onPick,
  busy,
}: {
  faceSrc: string | null;
  firstName: string | null;
  onPick: (text: string) => void;
  busy: boolean;
}) {
  const { user } = useDashboard();
  const { counts } = useDashboardActivity();
  const day = useDay(user?.id);
  // Read once, so the greeting does not change between the server and the browser render.
  const [hello] = useState(() => greeting(new Date().getHours()));

  const waiting = counts.inboxAction;
  const events = day?.events ?? null;
  const summary = day
    ? [
        events === null
          ? null
          : events.length === 0
            ? "Your calendar is clear today."
            : `You have ${plural(events.length, "meeting", "meetings")} today.`,
        day.handled > 0 ? `Since yesterday I settled ${plural(day.handled, "thing", "things")} under your rules.` : null,
        waiting > 0
          ? `${plural(waiting, "thing waits", "things wait")} for your OK.`
          : "Nothing needs you.",
      ]
        .filter(Boolean)
        .join(" ")
    : null;

  const hintFor = (card: QuickPrompt) => {
    if (!day) return card.hint;
    if (card.id === "radar" && events !== null) {
      return `${plural(events.length, "meeting", "meetings")} today, ${waiting} waiting for you`;
    }
    // Asked of the connection, not of today's events: a connected calendar whose events could not be read just now
    // would otherwise be told to connect, right above a setup step that says it is done.
    if (card.id === "schedule" && day.calendarConnected === false) return "Connect your calendar so it can offer times";
    return card.hint;
  };

  return (
    <div className="msg aria today-start">
      <span className="msg-persona-face">
        <Avatar size="sm" src={faceSrc} name="Your replica" />
      </span>
      <div className="bubble">
        <p className="msg-who">Your replica</p>
        <p className="ts-line">
          {hello}
          {firstName ? `, ${firstName}` : ""}.{summary && ` ${summary}`}
        </p>
        {events && events.length > 0 && (
          <ul className="ts-day">
            {events.slice(0, SHOWN_EVENTS).map((event, index) => (
              <li key={`${event.start}-${index}`}>
                <CalendarDays size={14} aria-hidden="true" />
                <time>{timeOf(event)}</time>
                <span>{event.title}</span>
              </li>
            ))}
            {events.length > SHOWN_EVENTS && (
              <li className="ts-day-more">
                <Link href="/dashboard/meetings">
                  {events.length - SHOWN_EVENTS} more today
                </Link>
              </li>
            )}
          </ul>
        )}
        <p className="ts-line">
          What should I take off your plate? I ask you before I send, book or pay anything.
        </p>
        <div className="ts-cards">
          {QUICK_PROMPTS.map((card) => {
            const Icon = card.icon;
            return (
              <button
                key={card.label}
                type="button"
                className={`ts-card ts-card--${card.tone}`}
                onClick={() => onPick(card.send)}
                disabled={busy}
              >
                <span className="ts-card-ico">
                  <Icon size={16} />
                </span>
                <b>{card.label}</b>
                <span>{hintFor(card)}</span>
              </button>
            );
          })}
        </div>
        <SetupSteps />
      </div>
    </div>
  );
}
