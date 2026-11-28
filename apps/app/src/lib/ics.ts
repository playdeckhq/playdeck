/**
 * One meeting as an iCalendar file (RFC 5545), for a person whose calendar is not connected: the meeting is
 * confirmed without them having a calendar, and this lets them add it to whatever calendar they use.
 */

export interface IcsMeeting {
  /** Stable across downloads, so adding the file twice updates the event instead of copying it. */
  uid: string;
  title: string;
  /** ISO 8601 instants. */
  start: string;
  end: string;
  description?: string;
  location?: string;
}

const CRLF = "\r\n";
// RFC 5545 §3.1: a content line is at most 75 octets; longer ones continue on a line that starts with a space.
const MAX_LINE_OCTETS = 75;

function utcStamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

// RFC 5545 §3.3.11: backslash, semicolon and comma are escaped, and a line break becomes a literal \n.
function escapeText(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r\n|\r|\n/g, "\\n");
}

function fold(line: string): string {
  const encoder = new TextEncoder();
  const parts: string[] = [];
  let current = "";
  let currentOctets = 0;
  for (const char of line) {
    const octets = encoder.encode(char).length;
    // Continuation lines spend one octet on their leading space.
    const limit = parts.length === 0 ? MAX_LINE_OCTETS : MAX_LINE_OCTETS - 1;
    if (currentOctets + octets > limit) {
      parts.push(current);
      current = "";
      currentOctets = 0;
    }
    current += char;
    currentOctets += octets;
  }
  parts.push(current);
  return parts.join(`${CRLF} `);
}

// A time that ends in Z or a UTC offset such as +05:30.
const HAS_OFFSET = /(?:[zZ]|[+-]\d{2}:?\d{2})$/;

// The API stores and books a time with no offset as UTC; a bare `new Date()` would read it as the viewer's local time.
function instant(value: string): Date {
  const text = value.trim();
  return new Date(HAS_OFFSET.test(text) ? text : `${text}Z`);
}

/** The file's text, or null when the meeting's times cannot be read. */
export function meetingIcs(meeting: IcsMeeting, now: Date = new Date()): string | null {
  const start = instant(meeting.start);
  const end = instant(meeting.end);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) return null;

  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Playdeck//Meetings//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:${escapeText(meeting.uid)}`,
    `DTSTAMP:${utcStamp(now)}`,
    `DTSTART:${utcStamp(start)}`,
    `DTEND:${utcStamp(end)}`,
    `SUMMARY:${escapeText(meeting.title)}`,
    ...(meeting.description ? [`DESCRIPTION:${escapeText(meeting.description)}`] : []),
    ...(meeting.location ? [`LOCATION:${escapeText(meeting.location)}`] : []),
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return lines.map(fold).join(CRLF) + CRLF;
}

/** A file name a calendar app will open: the title in plain characters, with the .ics extension. */
export function icsFileName(title: string): string {
  const base = title.normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/\s+/g, "-").toLowerCase();
  return `${base || "meeting"}.ics`;
}
