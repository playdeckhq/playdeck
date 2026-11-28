// Run with: npx tsx --test src/lib/ics.test.ts (the app has no test runner of its own).
import assert from "node:assert/strict";
import { test } from "node:test";

import { icsFileName, meetingIcs } from "./ics";

const MEETING = {
  uid: "task-1@playdeck.co",
  title: "Concordium demo walkthrough",
  start: "2026-12-01T08:30:00Z",
  end: "2026-12-01T09:00:00Z",
  description: "30-minute call, with Jordan Reed",
  location: "Video call",
};
const NOW = new Date("2026-11-23T16:00:00Z");

test("the event carries the meeting's times in UTC, its title and a stable id", () => {
  const ics = meetingIcs(MEETING, NOW);
  assert.ok(ics);
  const lines = ics.split("\r\n");
  assert.equal(lines[0], "BEGIN:VCALENDAR");
  assert.ok(lines.includes("UID:task-1@playdeck.co"));
  assert.ok(lines.includes("DTSTAMP:20261123T160000Z"));
  assert.ok(lines.includes("DTSTART:20261201T083000Z"));
  assert.ok(lines.includes("DTEND:20261201T090000Z"));
  assert.ok(lines.includes("SUMMARY:Concordium demo walkthrough"));
  assert.ok(lines.includes("LOCATION:Video call"));
  assert.ok(ics.endsWith("END:VCALENDAR\r\n"));
});

test("commas, semicolons, backslashes and line breaks are escaped", () => {
  const ics = meetingIcs({ ...MEETING, description: "Agenda: a, b; c\\d\nsecond line" }, NOW);
  assert.ok(ics?.includes("DESCRIPTION:Agenda: a\\, b\\; c\\\\d\\nsecond line"));
});

test("no line is longer than 75 octets, and folding keeps the text", () => {
  const long = "Notes ".repeat(40) + "café ".repeat(20);
  const ics = meetingIcs({ ...MEETING, description: long }, NOW);
  assert.ok(ics);
  const encoder = new TextEncoder();
  for (const line of ics.split("\r\n")) assert.ok(encoder.encode(line).length <= 75, line);
  const unfolded = ics.replace(/\r\n /g, "");
  assert.ok(unfolded.includes(`DESCRIPTION:${long}`));
});

test("times that cannot be read, or that end before they start, give no file", () => {
  assert.equal(meetingIcs({ ...MEETING, start: "not a time" }, NOW), null);
  assert.equal(meetingIcs({ ...MEETING, end: "2026-12-01T08:00:00Z" }, NOW), null);
});

test("the file name is the title in plain characters", () => {
  assert.equal(icsFileName("Concordium demo walkthrough"), "concordium-demo-walkthrough.ics");
  assert.equal(icsFileName("Café: plan / review!"), "cafe-plan-review.ics");
  assert.equal(icsFileName("!!!"), "meeting.ics");
});

test("a time with no offset is read as UTC, as the API books it", () => {
  const ics = meetingIcs({ ...MEETING, start: "2026-12-01T08:30:00", end: "2026-12-01T09:00:00+00:00" }, NOW);
  assert.ok(ics?.includes("DTSTART:20261201T083000Z"));
  assert.ok(ics?.includes("DTEND:20261201T090000Z"));
});

test("a lone carriage return is escaped too", () => {
  const ics = meetingIcs({ ...MEETING, description: "one\rtwo" }, NOW);
  assert.ok(ics?.includes("DESCRIPTION:one\\ntwo"));
});
