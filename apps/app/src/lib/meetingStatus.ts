/**
 * Human-facing meeting-status labels and timeline helpers.
 *
 * The backend uses a state machine (proposed → countered → accepted →
 * scheduled; plus declined/cancelled/book_failed). The UI should describe
 * those states from the current user's point of view.
 */

export type MeetingTicketStatus =
  | "proposed"
  | "countered"
  | "accepted"
  | "scheduled"
  | "declined"
  | "cancelled"
  | "book_failed";

export interface MeetingStatusContext {
  status: MeetingTicketStatus;
  /** True when the next required action is the current user's. */
  awaitingMe: boolean;
  /** True when the current user created/initiated the proposal. */
  iProposed: boolean;
}

const LABELS: Record<MeetingTicketStatus, string> = {
  proposed: "Proposed",
  countered: "Countered",
  accepted: "Accepted",
  scheduled: "Confirmed",
  declined: "Declined",
  cancelled: "Cancelled",
  book_failed: "Booking failed",
};

export function meetingStatusLabel(ctx: MeetingStatusContext): string {
  const { status, awaitingMe, iProposed } = ctx;

  switch (status) {
    case "proposed":
      if (awaitingMe) return "Needs you: your reply";
      if (iProposed) return "Request sent";
      return "Proposal received";

    case "countered":
      if (awaitingMe) return "Needs you: reply to the counter";
      return iProposed ? "Waiting for their reply" : "Waiting for their reply";

    case "accepted":
      return "Accepted · booking calendars";

    case "scheduled":
      return "Confirmed";

    case "book_failed":
      return "Booking failed";

    case "declined":
      return "Declined";

    case "cancelled":
      return "Cancelled";
  }
}

export const MEETING_STATUS_LABELS = LABELS;

/** A meeting as the screens hold it: enough to say where it stands, and for whom. */
export interface MeetingTicketLike {
  status: MeetingTicketStatus;
  initiator_user_id?: string | null;
  /** Every step so far, oldest first. Whoever made the last one is waiting for the other side. */
  history?: readonly { actor_user_id?: string | null }[] | null;
  payload?: { end_time?: string | null } | null;
  created_at?: string | null;
  updated_at?: string | null;
}

/** Where a meeting stands for `userId`: whether the next answer is theirs, and whether they proposed it. */
export function meetingContext(meeting: MeetingTicketLike, userId: string | null | undefined): MeetingStatusContext {
  const history = meeting.history ?? [];
  const lastActor = history[history.length - 1]?.actor_user_id;
  const answerable = meeting.status === "proposed" || meeting.status === "countered";
  return {
    status: meeting.status,
    awaitingMe: !!userId && answerable && lastActor !== userId,
    iProposed: !!userId && meeting.initiator_user_id === userId,
  };
}

// A meeting still asks something of someone in these states: an answer, a booking under way, or a retry after a
// booking failed. A confirmed meeting asks nothing more, and a declined or cancelled one is over.
const OPEN_STATUSES: ReadonlySet<MeetingTicketStatus> = new Set(["proposed", "countered", "accepted", "book_failed"]);

const movedAt = (meeting: MeetingTicketLike): number =>
  Date.parse(meeting.updated_at ?? meeting.created_at ?? "") || 0;

/** Of a conversation's meetings, the open one that moved last. */
export function newestOpenMeeting<T extends MeetingTicketLike>(meetings: readonly T[]): T | null {
  let newest: T | null = null;
  for (const meeting of meetings) {
    if (!OPEN_STATUSES.has(meeting.status)) continue;
    if (newest === null || movedAt(meeting) > movedAt(newest)) newest = meeting;
  }
  return newest;
}

// A confirmed meeting asks nothing more, but until it ends the conversation it is on is confirmed, not waiting. One
// with no end time to go by is not counted.
const isUpcomingConfirmed = (meeting: MeetingTicketLike, now: number): boolean =>
  meeting.status === "scheduled" && Date.parse(meeting.payload?.end_time ?? "") > now;

/**
 * The meeting a conversation's status speaks of: its newest open meeting, else a confirmed one that has not ended, so
 * a conversation whose meetings are all agreed says "Confirmed" instead of how far the personas have got.
 */
export function statusMeeting<T extends MeetingTicketLike>(meetings: readonly T[], now: number): T | null {
  return newestOpenMeeting(meetings) ?? meetings.find((meeting) => isUpcomingConfirmed(meeting, now)) ?? null;
}

export type MeetingTone = "wait" | "ok" | "stop";

/** The colour a meeting's status is shown in: waiting, going ahead or stopped. Null for a meeting that is over. */
export function meetingStatusTone(status: MeetingTicketStatus): MeetingTone | null {
  switch (status) {
    case "proposed":
    case "countered":
      return "wait";
    case "accepted":
    case "scheduled":
      return "ok";
    case "book_failed":
      return "stop";
    case "declined":
    case "cancelled":
      return null;
  }
}

/** Which end of a meeting someone is on: the one who proposed it, or the one it was proposed to. */
export type MeetingSide = "initiator" | "recipient";

// Matches the API's reason for a failed booking, "initiator calendar: <why>" or "recipient calendar: <why>" (written
// by book_accepted_meeting in services/api/services/meetings.py), and captures the side and the why.
const BOOKING_REASON = /^(initiator|recipient) calendar: (.+)$/i;

// The whys that have plain words, matched in lower case as the API writes them: "the time is no longer free" and
// "unknown error" from services/api/services/meetings.py, the rest from the calendar error wording in
// services/api/mcp/tools/error_utils.py ("<app> isn't connected yet", "Your <app> connection expired",
// "<app> is busy right now", "<app> didn't respond in time"). Each takes whose calendar it was.
const BOOKING_FAILURES: [RegExp, (whose: string) => string][] = [
  [/isn't connected|not connected/, (whose) => `${whose} calendar isn't connected, so it couldn't be booked.`],
  [/connection expired/, (whose) => `${whose} calendar needs to be connected again, so it couldn't be booked.`],
  [
    /^the time is no longer free$/,
    (whose) => `the time is no longer free on ${whose} calendar, so it couldn't be booked.`,
  ],
  [/is busy right now/, (whose) => `${whose} calendar was busy, so it couldn't be booked.`],
  [/didn't respond in time/, (whose) => `${whose} calendar didn't answer in time, so it couldn't be booked.`],
  [/^unknown error$/, (whose) => `something went wrong with ${whose} calendar, so it couldn't be booked.`],
];

/**
 * Why a booking failed, said about the person whose calendar it was: the viewer ("Your calendar ...") or the other
 * person, by name. A reason in any other form, or one with no plain words here, is shown as the API wrote it.
 */
export function bookingFailedWords(
  reason: string,
  { viewerSide, otherName }: { viewerSide: MeetingSide | null; otherName: string | null },
): string {
  const said = BOOKING_REASON.exec(reason.trim());
  if (!said || viewerSide === null) return reason;
  const why = said[2].trim().toLowerCase();
  const failure = BOOKING_FAILURES.find(([pattern]) => pattern.test(why));
  if (!failure) return reason;
  const whose = said[1].toLowerCase() === viewerSide ? "your" : otherName ? `${otherName}'s` : "their";
  const words = failure[1](whose);
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * What the booking did, said for the viewer. A meeting is confirmed when both people agree; it goes on each calendar
 * that is connected, and `withoutCalendar` names the sides that had none (the API writes it on the "booked" step).
 */
export function bookedWords(
  withoutCalendar: readonly MeetingSide[] | undefined,
  { viewerSide, otherName }: { viewerSide: MeetingSide | null; otherName: string | null },
): string {
  const missing = new Set(withoutCalendar ?? []);
  if (missing.size === 0) return "Added to both calendars";
  if (missing.size === 2 || viewerSide === null) return "Confirmed. Neither calendar is connected";
  if (missing.has(viewerSide)) return `Confirmed and added to ${otherName ? `${otherName}'s` : "their"} calendar`;
  return "Confirmed and added to your calendar";
}

export type TimelineStepState = "done" | "active" | "pending";

export interface MeetingTimelineStep {
  label: string;
  state: TimelineStepState;
}

export function meetingTimeline(ctx: MeetingStatusContext): MeetingTimelineStep[] {
  const { status, awaitingMe, iProposed } = ctx;

  switch (status) {
    case "proposed":
      return [
        { label: iProposed ? "Request sent" : "They proposed", state: "active" },
        { label: awaitingMe ? "Needs you" : "Waiting for them", state: "pending" },
        { label: "Confirmed", state: "pending" },
      ];

    case "countered":
      return [
        { label: iProposed ? "Request sent" : "They proposed", state: "done" },
        { label: iProposed ? "You countered" : "They countered", state: "active" },
        { label: awaitingMe ? "Needs you" : "Waiting for them", state: "pending" },
      ];

    case "accepted":
      return [
        { label: "Proposed", state: "done" },
        { label: "Accepted", state: "done" },
        { label: "Booking calendars", state: "active" },
      ];

    case "scheduled":
      return [
        { label: "Proposed", state: "done" },
        { label: "Accepted", state: "done" },
        { label: "Confirmed", state: "active" },
      ];

    case "book_failed":
      return [
        { label: "Proposed", state: "done" },
        { label: "Accepted", state: "done" },
        { label: "Booking failed", state: "active" },
      ];

    case "declined":
      return [
        { label: "Proposed", state: "done" },
        { label: "Declined", state: "active" },
      ];

    case "cancelled":
      return [
        { label: "Proposed", state: "done" },
        { label: "Cancelled", state: "active" },
      ];
  }
}
