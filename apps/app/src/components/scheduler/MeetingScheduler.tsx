"use client";

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import Link from "next/link";
import { CalendarPlus, Sparkles } from "@/components/ui/icons";
import { DotGrid } from "@/components/ui/DotGrid";
import { useDashboard } from "@/contexts/DashboardContext";
import {
  DEFAULT_DURATION,
  MAX_DURATION,
  MIN_DURATION,
  STEP_MINUTES,
  addDays,
  cityOf,
  clockText,
  dayHeading,
  dayOf,
  daysBetween,
  durationText,
  eventTitle,
  freeTimes,
  isoDay,
  overlaps,
  parseMeeting,
  resolveDay,
  segmentsOf,
  shortDate,
  typedName,
  type DaySpec,
} from "@/lib/meeting-parse";
import { BackGlyph, CloseGlyph, MinusGlyph, NextGlyph, PlusGlyph, ReturnGlyph, VideoGlyph } from "./glyphs";
import { MeetingInput } from "./MeetingInput";
import { MeetingTimeline, type TimelineRow } from "./MeetingTimeline";
import { PersonFace } from "./PersonFace";
import {
  bookMeeting,
  browserZone,
  calendarProblemOf,
  findPeople,
  problemMessage,
  readDay,
  type BookAnswer,
  type CalendarProblem,
  type DayAnswer,
  type SchedulerPerson,
} from "./schedulerApi";
import "./scheduler.css";

export interface BookedMeeting extends BookAnswer {
  title: string;
}

export interface MeetingSchedulerProps {
  /** Text to start from, as if typed: "Coffee with Sam Friday at 10am". */
  initialText?: string;
  /** Called once the meeting is on the calendar and the invites are sent. */
  onBooked?: (meeting: BookedMeeting) => void;
  /** Called by Escape, the close button and Done. Without it the card has no close button. */
  onClose?: () => void;
  autoFocus?: boolean;
}

type Lookup = { status: "found"; person: SchedulerPerson } | { status: "none" } | { status: "error" };

type DayLoad =
  | { status: "ok"; data: DayAnswer }
  | { status: "problem"; problem: CalendarProblem; message: string }
  | { status: "error"; message: string };

type Booking =
  | { status: "idle" }
  | { status: "booking" }
  | { status: "booked"; meeting: BookedMeeting; when: string }
  | { status: "failed"; message: string; problem: CalendarProblem | null };

// How long typing has to pause before the names typed so far are looked up.
const LOOKUP_PAUSE_MS = 250;
const MIN_NAME_LETTERS = 2;

const keyOf = (name: string) => name.trim().toLowerCase();

function daySpecKey(spec: DaySpec | null): string {
  if (!spec) return "";
  return spec.kind === "weekday" ? `${spec.weekday}:${spec.next}` : spec.kind;
}

function firstName(name: string): string {
  return name.includes("@") ? name : name.split(/\s+/)[0] || name;
}

function guestSub(person: SchedulerPerson): string {
  if (person.source === "team") return `In ${person.sub}`;
  return person.sub;
}

function ownerPicture(metadata: Record<string, unknown> | undefined): string | null {
  const picture = metadata?.avatar_url ?? metadata?.picture;
  return typeof picture === "string" && picture ? picture : null;
}

function exampleLines(people: SchedulerPerson[]): string[] {
  const [a, b] = people.map((p) => firstName(p.name));
  if (a && b) {
    return [`Sync with ${a} and ${b} tomorrow afternoon`, `Coffee with ${a} Friday at 10am for 30 min`, "Focus time tomorrow morning for 2h"];
  }
  if (a) {
    return [`Sync with ${a} tomorrow afternoon`, `Coffee with ${a} Friday at 10am for 30 min`, "Focus time tomorrow morning for 2h"];
  }
  return ["Call with name@company.com tomorrow afternoon", "Lunch tomorrow at 1pm for 1h", "Focus time tomorrow morning for 2h"];
}

/**
 * The meeting scheduler: one line of text for who and when, every person's busy time on that day, a band for the
 * meeting that can be dragged, and Book. Names are looked up among the people the owner is linked with; busy time
 * comes from Google Calendar through the API, as busy ranges only.
 */
export function MeetingScheduler({ initialText = "", onBooked, onClose, autoFocus = true }: MeetingSchedulerProps) {
  const { user } = useDashboard();
  const inputRef = useRef<HTMLInputElement>(null);

  const [text, setText] = useState(initialText);
  const parsed = useMemo(() => parseMeeting(text), [text]);
  // What the owner set by hand over what the text says; each is dropped when the text changes that same thing.
  const [dayShift, setDayShift] = useState(0);
  const [durationSet, setDurationSet] = useState<number | null>(null);
  const [startSet, setStartSet] = useState<number | null>(null);
  const [video, setVideo] = useState(true);
  const [booking, setBooking] = useState<Booking>({ status: "idle" });
  const [today] = useState(() => dayOf(new Date()));

  const isEmpty = text.trim() === "";
  const isBooked = booking.status === "booked";

  // ── Examples and the placeholder, from the owner's own people ──
  const [examplePeople, setExamplePeople] = useState<SchedulerPerson[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    findPeople("", controller.signal)
      .then((answer) => setExamplePeople(answer.people))
      .catch((error: unknown) => {
        // The examples fall back to ones without names; nothing for the owner to act on.
        if (!controller.signal.aborted) console.warn("[scheduler] could not read people for the examples", error);
      });
    return () => controller.abort();
  }, []);
  const examples = exampleLines(examplePeople);
  const placeholder = `Coffee with ${examplePeople[0] ? firstName(examplePeople[0].name) : "Sam"} Friday at 10am for 30 min`;

  // ── Looking up the names typed ──
  // One letter is still being typed, not a name: looking it up would put the first contact starting with it on the
  // invite.
  const names = parsed.people.filter((raw) => keyOf(raw).length >= MIN_NAME_LETTERS);
  const nameKeys = Array.from(new Set(names.map(keyOf).filter(Boolean)));
  const nameKeysJoined = nameKeys.join("\n");
  const [settledNames, setSettledNames] = useState(nameKeysJoined);
  useEffect(() => {
    const timer = setTimeout(() => setSettledNames(nameKeysJoined), LOOKUP_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [nameKeysJoined]);

  const [lookups, setLookups] = useState<Record<string, Lookup>>({});
  // Names asked for and not failed, so each name is asked once however often the text changes round it.
  const asked = useRef(new Set<string>());
  useEffect(() => {
    for (const name of settledNames ? settledNames.split("\n") : []) {
      if (asked.current.has(name)) continue;
      asked.current.add(name);
      findPeople(name)
        .then((answer) => {
          const best = answer.people[0];
          setLookups((prev) => ({ ...prev, [name]: best ? { status: "found", person: best } : { status: "none" } }));
        })
        .catch((error: unknown) => {
          console.warn("[scheduler] lookup failed", error);
          // Asked again the next time the text changes.
          asked.current.delete(name);
          setLookups((prev) => ({ ...prev, [name]: { status: "error" } }));
        });
    }
  }, [settledNames]);

  const people = names.map((raw) => ({ raw, lookup: lookups[keyOf(raw)] as Lookup | undefined }));
  const guests: SchedulerPerson[] = [];
  for (const { lookup } of people) {
    if (lookup?.status === "found" && !guests.some((g) => g.ref === lookup.person.ref)) guests.push(lookup.person);
  }
  const waitingFor = people.filter((p) => !p.lookup);
  const notFound = people.filter((p) => p.lookup && p.lookup.status !== "found");

  // ── The day and everyone's busy time on it ──
  const day = addDays(resolveDay(parsed.day, today), dayShift);
  const date = isoDay(day);
  const dayKey = `${date}|${guests.map((g) => g.ref).join(",")}`;
  const [days, setDays] = useState<Record<string, DayLoad>>({});
  const [retries, setRetries] = useState(0);
  const loaded = useRef(new Set<string>());
  useEffect(() => {
    if (isEmpty || loaded.current.has(dayKey)) return;
    const [wantedDate, refs] = dayKey.split("|");
    const controller = new AbortController();
    readDay(wantedDate, refs ? refs.split(",") : [], controller.signal)
      .then((data) => {
        loaded.current.add(dayKey);
        setDays((prev) => ({ ...prev, [dayKey]: { status: "ok", data } }));
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const problem = calendarProblemOf(error);
        const message = problemMessage(error) ?? "The calendars could not be read.";
        setDays((prev) => ({ ...prev, [dayKey]: problem ? { status: "problem", problem, message } : { status: "error", message } }));
      });
    return () => controller.abort();
  }, [isEmpty, dayKey, retries]);

  const current = days[dayKey];
  const ready = current?.status === "ok" ? current.data : null;
  // While a new guest's calendar is read, the busy time already known for that day stays on screen.
  const earlier = Object.entries(days)
    .reverse()
    .find(([key, load]) => key.startsWith(`${date}|`) && load.status === "ok")?.[1];
  const shownData = ready ?? (earlier?.status === "ok" ? earlier.data : null);
  const checking = !isEmpty && !current;
  // Until every typed name is looked up and read, no time is offered: a time free for the people known so far may
  // not be free for the one still coming.
  const settled = ready !== null && waitingFor.length === 0;

  const zone = shownData?.time_zone ?? browserZone();
  const guestBusy = (ref: string) => shownData?.guests.find((g) => g.ref === ref);
  const readable = ready ? ready.guests.filter((g) => g.status === "ok") : [];
  const leftOut = ready ? guests.filter((g) => ready.guests.find((r) => r.ref === g.ref)?.status !== "ok") : [];

  // ── The meeting's length and start ──
  const duration = durationSet ?? parsed.duration ?? DEFAULT_DURATION;
  const suggestions = ready && settled
    ? freeTimes({
        busy: [ready.owner.busy, ...readable.map((g) => g.busy)],
        duration,
        notBefore: ready.now_min,
        daypart: parsed.daypart,
      })
    : [];
  const start = startSet ?? parsed.time ?? suggestions[0] ?? null;
  const end = start === null ? null : start + duration;

  const ownerClash = ready !== null && start !== null && end !== null && overlaps(start, end, ready.owner.busy);
  const busyGuests = ready && start !== null && end !== null
    ? guests.filter((g) => {
        const read = ready.guests.find((r) => r.ref === g.ref);
        return read?.status === "ok" && overlaps(start, end, read.busy);
      })
    : [];
  const clash = ownerClash || busyGuests.length > 0;

  const problem = current?.status === "problem" ? current : null;
  const canBook =
    !isBooked &&
    booking.status !== "booking" &&
    start !== null &&
    ready !== null &&
    waitingFor.length === 0 &&
    notFound.length === 0;

  const title = eventTitle(
    parsed.title || (names.length > 0 ? "Meeting" : ""),
    people.map(({ raw, lookup }) => (lookup?.status === "found" ? firstName(lookup.person.name) : typedName(raw))),
  );

  // ── What the owner does ──
  const changeText = (next: string) => {
    const nextParsed = parseMeeting(next);
    if (daySpecKey(nextParsed.day) !== daySpecKey(parsed.day)) setDayShift(0);
    if (nextParsed.duration !== parsed.duration) setDurationSet(null);
    if (nextParsed.time !== parsed.time) setStartSet(null);
    if (booking.status === "failed") setBooking({ status: "idle" });
    setText(next);
  };

  const nudge = (minutes: number) => {
    const from = start ?? suggestions[0] ?? 9 * 60;
    setStartSet(Math.min(24 * 60 - duration, Math.max(0, from + minutes)));
  };

  const changeDuration = (minutes: number) => {
    setDurationSet(Math.min(MAX_DURATION, Math.max(MIN_DURATION, duration + minutes)));
  };

  const book = async () => {
    if (!canBook || start === null) return;
    setBooking({ status: "booking" });
    try {
      const answer = await bookMeeting({
        title,
        date,
        start_min: start,
        duration_min: duration,
        guests: guests.map((g) => g.ref),
        video,
        tz: browserZone(),
      });
      const meeting = { ...answer, title };
      setBooking({ status: "booked", meeting, when: `${shortDate(day)}, ${clockText(start)}` });
      onBooked?.(meeting);
    } catch (error) {
      const failedProblem = calendarProblemOf(error);
      setBooking({
        status: "failed",
        problem: failedProblem,
        message: problemMessage(error) ?? (error instanceof Error ? error.message : "The meeting was not booked."),
      });
    }
  };

  const startOver = () => {
    setText("");
    setDayShift(0);
    setDurationSet(null);
    setStartSet(null);
    setBooking({ status: "idle" });
    inputRef.current?.focus();
  };

  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      if (isBooked) onClose?.();
      else void book();
      return;
    }
    if (event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      nudge(event.key === "ArrowLeft" ? -STEP_MINUTES : STEP_MINUTES);
    }
  };

  const onCardKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape" && onClose) {
      event.preventDefault();
      onClose();
    }
  };

  // ── Rows of the timeline ──
  const rows: TimelineRow[] = [
    {
      key: "owner",
      name: "You",
      sub: problem ? (problem.problem === "google_sign_in_expired" ? "Sign-in expired" : "Not connected") : cityOf(zone),
      avatarSrc: ownerPicture(user?.user_metadata),
      state: problem ? "unreadable" : shownData ? "ok" : "loading",
      busy: shownData?.owner.busy ?? [],
      lookingUp: false,
    },
  ];
  const listed = new Set<string>();
  for (const { raw, lookup } of people) {
    if (lookup?.status === "found") {
      if (listed.has(lookup.person.ref)) continue;
      listed.add(lookup.person.ref);
      const read = guestBusy(lookup.person.ref);
      rows.push({
        key: lookup.person.ref,
        name: lookup.person.name,
        sub: read?.status === "not_shared"
          ? "Calendar not shared"
          : read?.status === "no_calendar"
            ? "No calendar connected"
            : guestSub(lookup.person),
        avatarSrc: lookup.person.avatar_url,
        state: !read ? "loading" : read.status === "ok" ? "ok" : "unreadable",
        busy: read?.busy ?? [],
        lookingUp: false,
      });
      continue;
    }
    rows.push({
      key: `typed:${keyOf(raw)}`,
      name: typedName(raw),
      sub: !lookup ? "Looking up…" : lookup.status === "error" ? "Could not look up" : "Not found",
      avatarSrc: null,
      state: lookup ? "unreadable" : "loading",
      busy: [],
      lookingUp: !lookup,
    });
  }

  const heading = dayHeading(day, today);
  const guestCount = guests.length;
  const whenLine = start === null || end === null
    ? "Pick a time"
    : `${shortDate(day)} · ${clockText(start)} – ${clockText(end)} · ${guestCount === 0 ? "Just you" : `${guestCount} guest${guestCount === 1 ? "" : "s"}`}`;
  const barState = isBooked ? "is-ok" : start === null ? "is-none" : clash ? "is-clash" : "is-ok";

  return (
    <section className="sch-card" aria-label="Schedule a meeting" onKeyDown={onCardKeyDown}>
      <div className="sch-top">
        <span className="sch-top-icon" aria-hidden="true">
          <CalendarPlus size={18} />
        </span>
        <MeetingInput
          value={text}
          tokens={parsed.tokens}
          onChange={changeText}
          onKeyDown={onInputKeyDown}
          placeholder={placeholder}
          readOnly={isBooked}
          autoFocus={autoFocus}
          inputRef={inputRef}
        />
        <button
          type="button"
          className="sch-enter"
          onClick={() => void book()}
          disabled={!canBook}
          aria-label="Book (Enter)"
          title="Book (Enter)"
        >
          <ReturnGlyph />
        </button>
        {onClose && (
          <button type="button" className="sch-close" onClick={onClose} aria-label="Back to chat (Esc)" title="Back to chat (Esc)">
            <CloseGlyph size={15} />
          </button>
        )}
      </div>

      {isEmpty ? (
        <div className="sch-examples">
          <p className="sch-examples-head">Try one</p>
          <ul>
            {examples.map((line) => (
              <li key={line}>
                <button
                  type="button"
                  onClick={() => {
                    changeText(line);
                    inputRef.current?.focus();
                  }}
                >
                  <Sparkles size={15} className="sch-spark" />
                  <span>
                    {segmentsOf(line, parseMeeting(line).tokens).map((segment, index) => (
                      <span key={index} className={segment.kind ? `sch-word-${segment.kind}` : undefined}>
                        {segment.text}
                      </span>
                    ))}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <div className="sch-body">
          <div className="sch-day">
            <p className="sch-day-name">
              <b>{heading.name}</b> <span>{heading.date}</span>
              {checking && <DotGrid className="sch-day-wait" />}
            </p>
            <div className="sch-day-nav">
              <button
                type="button"
                onClick={() => setDayShift((shift) => shift - 1)}
                disabled={daysBetween(today, day) <= 0 || isBooked}
                aria-label="Day before"
              >
                <BackGlyph size={15} />
              </button>
              <button type="button" onClick={() => setDayShift((shift) => shift + 1)} disabled={isBooked} aria-label="Day after">
                <NextGlyph size={15} />
              </button>
            </div>
          </div>

          <MeetingTimeline
            rows={rows}
            start={start}
            duration={duration}
            clash={clash}
            onStartChange={(next) => {
              if (!isBooked) setStartSet(next);
            }}
            onNudge={(minutes) => {
              if (!isBooked) nudge(minutes);
            }}
          />

          <div className="sch-free" aria-live="polite">
            {checking || (ready && !settled) ? (
              <span className="sch-muted">Checking calendars…</span>
            ) : ready && suggestions.length > 0 ? (
              <>
                <span className="sch-free-label">
                  <Sparkles size={14} className="sch-spark" />
                  {guestCount === 0 ? "You're free at" : "Everyone's free at"}
                </span>
                {suggestions.map((minute) => (
                  <button
                    key={minute}
                    type="button"
                    className={`sch-chip${minute === start ? " is-picked" : ""}`}
                    onClick={() => setStartSet(minute)}
                    disabled={isBooked}
                  >
                    {clockText(minute)}
                  </button>
                ))}
              </>
            ) : ready ? (
              <span className="sch-muted">No common free time this day. Try the next one.</span>
            ) : null}
          </div>
          {ready && leftOut.length > 0 && (
            <p className="sch-note">
              {leftOut.map((g) => firstName(g.name)).join(", ")} {leftOut.length === 1 ? "is" : "are"} not counted in free times: no calendar to read.
            </p>
          )}

          <div className="sch-event">
            <div className="sch-event-head">
              <span className={`sch-event-bar ${barState}`} aria-hidden="true" />
              <div className="sch-event-text">
                <p className="sch-event-title">{isBooked ? booking.meeting.title : title}</p>
                <p className="sch-event-when">{isBooked ? `Booked · ${booking.when}` : whenLine}</p>
              </div>
              {guests.length > 0 && (
                <span className="sch-stack" aria-hidden="true">
                  {guests.slice(0, 3).map((g) => (
                    <PersonFace key={g.ref} name={g.name} src={g.avatar_url} size="sm" />
                  ))}
                </span>
              )}
            </div>

            {isBooked ? (
              <div className="sch-controls">
                <div className="sch-links">
                  {booking.meeting.link && (
                    <a href={booking.meeting.link} target="_blank" rel="noreferrer">
                      Open in Calendar
                    </a>
                  )}
                  {booking.meeting.meet_link && (
                    <a href={booking.meeting.meet_link} target="_blank" rel="noreferrer">
                      Meet link
                    </a>
                  )}
                </div>
                <div className="sch-controls-end">
                  <button type="button" className="sch-quiet" onClick={startOver}>
                    Book another
                  </button>
                  {onClose && (
                    <button type="button" className="sch-book" onClick={onClose}>
                      Done <ReturnGlyph />
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="sch-controls">
                <button
                  type="button"
                  className={`sch-round sch-video${video ? " is-on" : ""}`}
                  onClick={() => setVideo((on) => !on)}
                  aria-pressed={video}
                  aria-label={video ? "Google Meet link on" : "Google Meet link off"}
                  title={video ? "Adds a Google Meet link" : "No video link"}
                >
                  <VideoGlyph />
                </button>
                <button
                  type="button"
                  className="sch-round"
                  onClick={() => changeDuration(-STEP_MINUTES)}
                  disabled={duration <= MIN_DURATION}
                  aria-label="Shorter by 15 minutes"
                >
                  <MinusGlyph size={15} />
                </button>
                <span className="sch-length" aria-live="polite">{durationText(duration)}</span>
                <button
                  type="button"
                  className="sch-round"
                  onClick={() => changeDuration(STEP_MINUTES)}
                  disabled={duration >= MAX_DURATION}
                  aria-label="Longer by 15 minutes"
                >
                  <PlusGlyph size={15} />
                </button>
                <button type="button" className="sch-book" onClick={() => void book()} disabled={!canBook}>
                  {booking.status === "booking" ? (
                    <>
                      <DotGrid /> Booking
                    </>
                  ) : (
                    <>
                      Book <ReturnGlyph />
                    </>
                  )}
                </button>
              </div>
            )}

            <StatusLine
              booking={booking}
              problem={problem}
              dayError={current?.status === "error" ? current.message : null}
              onRetry={() => {
                setDays((prev) => {
                  const next = { ...prev };
                  delete next[dayKey];
                  return next;
                });
                setRetries((count) => count + 1);
              }}
              waitingFor={waitingFor.map((p) => typedName(p.raw))}
              checking={checking}
              notFound={notFound.map((p) => typedName(p.raw))}
              ownerClash={ownerClash}
              busyGuests={busyGuests.map((g) => firstName(g.name))}
            />
          </div>
        </div>
      )}
    </section>
  );
}

interface StatusLineProps {
  booking: Booking;
  problem: { problem: CalendarProblem; message: string } | null;
  dayError: string | null;
  onRetry: () => void;
  waitingFor: string[];
  checking: boolean;
  notFound: string[];
  ownerClash: boolean;
  busyGuests: string[];
}

/** The one line under the controls: the most pressing of what stops a booking, or a warning about the time. */
function StatusLine({ booking, problem, dayError, onRetry, waitingFor, checking, notFound, ownerClash, busyGuests }: StatusLineProps) {
  const expired =
    (booking.status === "failed" && booking.problem === "google_sign_in_expired") ||
    problem?.problem === "google_sign_in_expired";
  if (expired) {
    return (
      <p className="sch-status is-warn" role="alert">
        Your Google sign-in has expired. <Link href="/dashboard/vault">Sign in to Google again</Link>
      </p>
    );
  }
  if (problem?.problem === "google_not_connected" || (booking.status === "failed" && booking.problem === "google_not_connected")) {
    return (
      <p className="sch-status is-warn" role="alert">
        Booking needs Google Calendar. <Link href="/dashboard/vault">Connect Google Calendar</Link>
      </p>
    );
  }
  if (booking.status === "failed") {
    return <p className="sch-status is-warn" role="alert">{booking.message}</p>;
  }
  if (problem || dayError) {
    return (
      <p className="sch-status is-warn" role="alert">
        {problem?.message ?? dayError}{" "}
        <button type="button" className="sch-link-button" onClick={onRetry}>
          Try again
        </button>
      </p>
    );
  }
  if (booking.status === "booked") {
    return <p className="sch-status is-done">On your calendar. Invites are on their way.</p>;
  }
  if (waitingFor.length > 0) {
    return (
      <p className="sch-status">
        <DotGrid /> Looking up {waitingFor[0]}…
      </p>
    );
  }
  if (checking) {
    return (
      <p className="sch-status">
        <DotGrid /> Checking calendars…
      </p>
    );
  }
  if (notFound.length > 0) {
    return (
      <p className="sch-status is-warn">
        No one called “{notFound[0]}” among your people. Type their email address instead.
      </p>
    );
  }
  if (ownerClash || busyGuests.length > 0) {
    const who = ownerClash
      ? "You already have something then"
      : `${busyGuests.length === 1 ? busyGuests[0] : `${busyGuests.slice(0, -1).join(", ")} and ${busyGuests[busyGuests.length - 1]}`} ${busyGuests.length === 1 ? "is" : "are"} busy then`;
    return <p className="sch-status is-clash">{who}</p>;
  }
  return null;
}

export default MeetingScheduler;
