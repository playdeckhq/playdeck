// Run with: npx tsx --test src/lib/meeting-parse.test.ts (the app has no test runner of its own).
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  clockText,
  cityOf,
  dayHeading,
  durationText,
  eventTitle,
  freeTimes,
  isoDay,
  parseMeeting,
  resolveDay,
  segmentsOf,
  typedName,
  type CalendarDay,
} from "./meeting-parse";

// Wednesday 9 December 2026.
const WEDNESDAY: CalendarDay = { year: 2026, month: 12, day: 9 };
const FRIDAY: CalendarDay = { year: 2026, month: 12, day: 11 };

const kinds = (text: string) => {
  const parsed = parseMeeting(text);
  return parsed.tokens.map((t) => [t.kind, text.slice(t.start, t.end)]);
};

test("the full example line gives people, day, time, length and title", () => {
  const parsed = parseMeeting("Coffee with Sam and Priya Friday at 10am for 30 min");
  assert.equal(parsed.title, "Coffee");
  assert.deepEqual(parsed.people, ["Sam", "Priya"]);
  assert.deepEqual(parsed.day, { kind: "weekday", weekday: 5, next: false });
  assert.equal(parsed.time, 600);
  assert.equal(parsed.duration, 30);
  assert.deepEqual(kinds("Coffee with Sam and Priya Friday at 10am for 30 min"), [
    ["person", "Sam"], ["person", "Priya"], ["day", "Friday"], ["time", "10am"], ["duration", "30 min"],
  ]);
});

test("names are split by and, ampersands and commas, and a full name stays one person", () => {
  assert.deepEqual(parseMeeting("sync with jilles, harshil & ana").people, ["jilles", "harshil", "ana"]);
  assert.deepEqual(parseMeeting("lunch with John Smith and sam@acme.com tomorrow").people, ["John Smith", "sam@acme.com"]);
  assert.deepEqual(parseMeeting("call with sam@acme.com priya").people, ["sam@acme.com", "priya"]);
});

test("a half typed and is not taken as part of the name before it", () => {
  assert.deepEqual(parseMeeting("meeting with jilles an").people, ["jilles"]);
  assert.deepEqual(parseMeeting("meeting with jilles and").people, ["jilles"]);
  assert.deepEqual(parseMeeting("meeting with jilles and harshi").people, ["jilles", "harshi"]);
});

test("the list of names ends at a word about the meeting", () => {
  assert.deepEqual(parseMeeting("coffee with sam about the launch").people, ["sam"]);
  assert.deepEqual(parseMeeting("coffee with sam tomorrow").people, ["sam"]);
  assert.deepEqual(parseMeeting("coffee with sam for 45m").people, ["sam"]);
});

test("the title is what is left before with, and works while typing", () => {
  assert.equal(parseMeeting("m").title, "M");
  assert.equal(parseMeeting("meeting wit").title, "Meeting wit");
  assert.equal(parseMeeting("meeting with ").title, "Meeting");
  assert.equal(parseMeeting("Focus time tomorrow morning for 2h").title, "Focus time");
  assert.equal(parseMeeting("Focus time for 2h").title, "Focus time");
  assert.equal(parseMeeting("with sam").title, "");
});

test("times in the forms people type", () => {
  assert.equal(parseMeeting("at 3:30pm").time, 15 * 60 + 30);
  assert.equal(parseMeeting("10 am").time, 600);
  assert.equal(parseMeeting("at 3").time, 15 * 60);
  assert.equal(parseMeeting("at 9").time, 9 * 60);
  assert.equal(parseMeeting("15:00").time, 15 * 60);
  assert.equal(parseMeeting("12pm").time, 12 * 60);
  assert.equal(parseMeeting("12am").time, 0);
  assert.equal(parseMeeting("noon").time, 12 * 60);
  // A bare number with nothing round it is not a time.
  assert.equal(parseMeeting("sync 3 people").time, null);
  assert.equal(parseMeeting("at 13pm").time, null);
});

test("lengths in the forms people type, kept to quarter hours", () => {
  assert.equal(parseMeeting("for 30 min").duration, 30);
  assert.equal(parseMeeting("45m").duration, 45);
  assert.equal(parseMeeting("1h").duration, 60);
  assert.equal(parseMeeting("2h").duration, 120);
  assert.equal(parseMeeting("1.5h").duration, 90);
  assert.equal(parseMeeting("for an hour").duration, 60);
  assert.equal(parseMeeting("half an hour").duration, 30);
  assert.equal(parseMeeting("for 20 minutes").duration, 15);
  assert.equal(parseMeeting("5m").duration, 15);
  assert.equal(parseMeeting("for 12 hours").duration, 480);
});

test("day words and parts of the day", () => {
  assert.deepEqual(parseMeeting("today").day, { kind: "today" });
  assert.deepEqual(parseMeeting("tomorrow afternoon").day, { kind: "tomorrow" });
  assert.equal(parseMeeting("tomorrow afternoon").daypart, "afternoon");
  assert.deepEqual(parseMeeting("next tue").day, { kind: "weekday", weekday: 2, next: true });
  assert.deepEqual(parseMeeting("tonight").day, { kind: "today" });
  assert.deepEqual(kinds("Sync tomorrow afternoon"), [["day", "tomorrow"], ["time", "afternoon"]]);
});

test("a day resolves from today, defaulting to the next working day", () => {
  assert.equal(isoDay(resolveDay(null, WEDNESDAY)), "2026-12-10");
  // From Friday, no day typed means Monday, not Saturday.
  assert.equal(isoDay(resolveDay(null, FRIDAY)), "2026-12-14");
  assert.equal(isoDay(resolveDay({ kind: "today" }, WEDNESDAY)), "2026-12-09");
  assert.equal(isoDay(resolveDay({ kind: "weekday", weekday: 5, next: false }, WEDNESDAY)), "2026-12-11");
  // Friday is still to come this week, so "next Friday" is the week after.
  assert.equal(isoDay(resolveDay({ kind: "weekday", weekday: 5, next: true }, WEDNESDAY)), "2026-12-18");
  // Monday has passed this week, so "next Monday" is the coming one.
  assert.equal(isoDay(resolveDay({ kind: "weekday", weekday: 1, next: true }, WEDNESDAY)), "2026-12-14");
  // A weekday named on that very day means the one a week on.
  assert.equal(isoDay(resolveDay({ kind: "weekday", weekday: 3, next: false }, WEDNESDAY)), "2026-12-16");
  // Across a month and a year.
  assert.equal(isoDay(resolveDay({ kind: "tomorrow" }, { year: 2026, month: 12, day: 31 })), "2027-01-01");
});

test("day headings", () => {
  assert.deepEqual(dayHeading(WEDNESDAY, WEDNESDAY), { name: "Today", date: "9 Dec" });
  assert.deepEqual(dayHeading({ year: 2026, month: 12, day: 10 }, WEDNESDAY), { name: "Tomorrow", date: "10 Dec" });
  assert.deepEqual(dayHeading(FRIDAY, WEDNESDAY), { name: "Friday", date: "11 Dec" });
  assert.deepEqual(dayHeading({ year: 2027, month: 1, day: 20 }, WEDNESDAY), { name: "Wed", date: "20 Jan 2027" });
});

test("event titles name the guests", () => {
  assert.equal(eventTitle("", []), "Meeting");
  assert.equal(eventTitle("Meeting", ["Jilles"]), "Meeting with Jilles");
  assert.equal(eventTitle("Meeting", ["Jilles", "Harshil"]), "Meeting with Jilles & Harshil");
  assert.equal(eventTitle("Sync", ["A", "B", "C"]), "Sync with A, B & C");
  assert.equal(typedName("harshi"), "Harshi");
  assert.equal(typedName("sam@acme.com"), "sam@acme.com");
});

test("segments put the text back together", () => {
  const text = "Coffee with Sam Friday";
  const parsed = parseMeeting(text);
  const segments = segmentsOf(text, parsed.tokens);
  assert.equal(segments.map((s) => s.text).join(""), text);
  assert.deepEqual(segments.filter((s) => s.kind).map((s) => s.kind), ["person", "day"]);
});

test("free times are the earliest common ones, spread out and never in the past", () => {
  const lunch = [{ start_min: 12 * 60 + 30, end_min: 14 * 60 + 15 }];
  assert.deepEqual(freeTimes({ busy: [lunch], duration: 30 }), [540, 600, 660]);
  assert.deepEqual(
    freeTimes({ busy: [lunch, [{ start_min: 540, end_min: 690 }]], duration: 45 }),
    [690, 14 * 60 + 30, 15 * 60 + 30],
  );
  assert.deepEqual(freeTimes({ busy: [], duration: 30, notBefore: 10 * 60 + 5 }), [630, 690, 750]);
  assert.deepEqual(freeTimes({ busy: [lunch], duration: 30, daypart: "afternoon" }), [14 * 60 + 30, 15 * 60 + 30, 16 * 60 + 30]);
  // A full day has no free time to offer.
  assert.deepEqual(freeTimes({ busy: [[{ start_min: 0, end_min: 1440 }]], duration: 30 }), []);
});

test("clock words", () => {
  assert.equal(clockText(540), "9:00 AM");
  assert.equal(clockText(12 * 60 + 45), "12:45 PM");
  assert.equal(clockText(0), "12:00 AM");
  assert.equal(durationText(45), "45 min");
  assert.equal(durationText(90), "1 h 30");
  assert.equal(cityOf("Asia/Kolkata"), "Kolkata");
  assert.equal(cityOf("America/Argentina/Buenos_Aires"), "Buenos Aires");
});

test("a zone's old city name reads as the city's name today", () => {
  assert.equal(cityOf("Asia/Calcutta"), "Kolkata");
  assert.equal(cityOf("Asia/Kolkata"), "Kolkata");
  assert.equal(cityOf("America/New_York"), "New York");
});
