// Run with: npx tsx --test src/lib/meetingStatus.test.ts (the app has no test runner of its own).
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  bookedWords,
  bookingFailedWords,
  meetingContext,
  meetingStatusLabel,
  meetingStatusTone,
  newestOpenMeeting,
  statusMeeting,
  type MeetingTicketLike,
} from "./meetingStatus";

const ALEX = "user-alex";
const JORDAN = "user-jordan";

const meeting = (overrides: Partial<MeetingTicketLike> & { id?: string } = {}) => ({
  id: "m1",
  status: "proposed" as const,
  initiator_user_id: JORDAN,
  history: [{ actor_user_id: JORDAN }],
  created_at: "2026-11-23T10:00:00.000Z",
  updated_at: "2026-11-23T10:00:00.000Z",
  ...overrides,
});

test("the next answer is whoever did not make the last move, and only while there is a question open", () => {
  assert.deepEqual(meetingContext(meeting(), ALEX), { status: "proposed", awaitingMe: true, iProposed: false });
  assert.deepEqual(meetingContext(meeting(), JORDAN), { status: "proposed", awaitingMe: false, iProposed: true });

  const countered = meeting({ status: "countered", history: [{ actor_user_id: JORDAN }, { actor_user_id: ALEX }] });
  assert.equal(meetingContext(countered, ALEX).awaitingMe, false);
  assert.equal(meetingContext(countered, JORDAN).awaitingMe, true);

  for (const status of ["accepted", "scheduled", "book_failed", "declined", "cancelled"] as const) {
    assert.equal(meetingContext(meeting({ status }), ALEX).awaitingMe, false, status);
  }
  assert.deepEqual(meetingContext(meeting(), null), { status: "proposed", awaitingMe: false, iProposed: false });
});

test("a conversation's status and its meeting card say the same thing", () => {
  assert.equal(meetingStatusLabel(meetingContext(meeting(), ALEX)), "Needs you: your reply");
  assert.equal(meetingStatusLabel(meetingContext(meeting(), JORDAN)), "Request sent");
  assert.equal(meetingStatusLabel(meetingContext(meeting({ status: "book_failed" }), ALEX)), "Booking failed");
});

test("the status speaks of the open meeting that moved last", () => {
  const older = meeting({ id: "older", updated_at: "2026-11-23T09:00:00.000Z" });
  const failed = meeting({ id: "failed", status: "book_failed", updated_at: "2026-11-23T11:00:00.000Z" });
  assert.equal(newestOpenMeeting([older, failed])?.id, "failed");
  assert.equal(newestOpenMeeting([failed, older])?.id, "failed");

  // A confirmed, declined or cancelled meeting asks nothing more, however recent.
  const confirmed = meeting({ id: "confirmed", status: "scheduled", updated_at: "2026-11-23T12:00:00.000Z" });
  const declined = meeting({ id: "declined", status: "declined", updated_at: "2026-11-23T12:00:00.000Z" });
  assert.equal(newestOpenMeeting([older, confirmed, declined])?.id, "older");
  assert.equal(newestOpenMeeting([confirmed, declined]), null);
  assert.equal(newestOpenMeeting([]), null);

  // A row with no update time is placed by when it was made.
  const fresh = meeting({ id: "fresh", updated_at: null, created_at: "2026-11-23T10:30:00.000Z" });
  assert.equal(newestOpenMeeting([older, fresh])?.id, "fresh");
});

test("with nothing open, a confirmed meeting still to come makes the conversation confirmed", () => {
  const now = Date.parse("2026-11-23T12:00:00.000Z");
  const ahead = meeting({ id: "ahead", status: "scheduled", payload: { end_time: "2026-11-24T10:30:00.000Z" } });
  const ended = meeting({ id: "ended", status: "scheduled", payload: { end_time: "2026-11-23T11:30:00.000Z" } });
  const open = meeting({ id: "open" });

  // An open meeting still speaks first: it asks something of someone.
  assert.equal(statusMeeting([ahead, open], now)?.id, "open");
  assert.equal(statusMeeting([ended, ahead], now)?.id, "ahead");

  const shown = statusMeeting([ahead], now);
  assert.ok(shown);
  const where = meetingContext(shown, ALEX);
  assert.equal(meetingStatusLabel(where), "Confirmed");
  assert.equal(meetingStatusTone(where.status), "ok");

  // One that has ended, or has no end time to go by, says nothing; nor does a declined or cancelled one.
  assert.equal(statusMeeting([ended], now), null);
  assert.equal(statusMeeting([meeting({ status: "scheduled" })], now), null);
  assert.equal(statusMeeting([meeting({ status: "declined" }), meeting({ status: "cancelled" })], now), null);
});

test("a meeting's colour follows its status", () => {
  assert.equal(meetingStatusTone("proposed"), "wait");
  assert.equal(meetingStatusTone("countered"), "wait");
  assert.equal(meetingStatusTone("accepted"), "ok");
  assert.equal(meetingStatusTone("scheduled"), "ok");
  assert.equal(meetingStatusTone("book_failed"), "stop");
  assert.equal(meetingStatusTone("declined"), null);
  assert.equal(meetingStatusTone("cancelled"), null);
});

test("a failed booking names whose calendar stopped it, from where the viewer stands", () => {
  const reason = "initiator calendar: create isn't connected yet";
  assert.equal(
    bookingFailedWords(reason, { viewerSide: "recipient", otherName: "Jordan Reed" }),
    "Jordan Reed's calendar isn't connected, so it couldn't be booked.",
  );
  assert.equal(
    bookingFailedWords(reason, { viewerSide: "initiator", otherName: "Alex Morgan" }),
    "Your calendar isn't connected, so it couldn't be booked.",
  );
  assert.equal(
    bookingFailedWords(reason, { viewerSide: "recipient", otherName: null }),
    "Their calendar isn't connected, so it couldn't be booked.",
  );
  assert.equal(
    bookingFailedWords("recipient calendar: Your Google connection expired", { viewerSide: "initiator", otherName: "Alex Morgan" }),
    "Alex Morgan's calendar needs to be connected again, so it couldn't be booked.",
  );
  assert.equal(
    bookingFailedWords("recipient calendar: the time is no longer free", { viewerSide: "recipient", otherName: "Jordan Reed" }),
    "The time is no longer free on your calendar, so it couldn't be booked.",
  );
  assert.equal(
    bookingFailedWords("initiator calendar: unknown error", { viewerSide: "recipient", otherName: "Jordan Reed" }),
    "Something went wrong with Jordan Reed's calendar, so it couldn't be booked.",
  );
});

test("a reason with no plain words, or a viewer on neither side, keeps the API's words", () => {
  const unmapped = "initiator calendar: That Google item wasn't found";
  assert.equal(bookingFailedWords(unmapped, { viewerSide: "recipient", otherName: "Jordan Reed" }), unmapped);
  const crashed = "booking worker crashed: timeout";
  assert.equal(bookingFailedWords(crashed, { viewerSide: "recipient", otherName: "Jordan Reed" }), crashed);
  const known = "initiator calendar: create isn't connected yet";
  assert.equal(bookingFailedWords(known, { viewerSide: null, otherName: "Jordan Reed" }), known);
});

test("the booked step says whose calendar holds the meeting, for the viewer", () => {
  const viewer = { viewerSide: "recipient" as const, otherName: "Jordan Reed" };
  assert.equal(bookedWords(undefined, viewer), "Added to both calendars");
  assert.equal(bookedWords([], viewer), "Added to both calendars");
  assert.equal(bookedWords(["initiator", "recipient"], viewer), "Confirmed. Neither calendar is connected");
  assert.equal(bookedWords(["recipient"], viewer), "Confirmed and added to Jordan Reed's calendar");
  assert.equal(bookedWords(["recipient"], { viewerSide: "recipient", otherName: null }), "Confirmed and added to their calendar");
  assert.equal(bookedWords(["initiator"], viewer), "Confirmed and added to your calendar");
  assert.equal(bookedWords(["initiator"], { viewerSide: null, otherName: null }), "Confirmed. Neither calendar is connected");
});
