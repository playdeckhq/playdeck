/**
 * Reading a typed meeting line ("Coffee with Sam and Priya Friday at 10am for 30 min") on every keystroke, with no
 * call to a model: the people, the day, the time, the length and the title, plus where each sits in the text so the
 * box can colour it. Also the time arithmetic of the scheduler card: clock words, day labels, free times.
 *
 * Times of day are minutes since midnight on the owner's wall clock, the unit the scheduler API answers in.
 */

export type TokenKind = "person" | "day" | "time" | "duration";

export interface Token {
  kind: TokenKind;
  /** Offsets into the typed text, end exclusive. */
  start: number;
  end: number;
}

export type DaySpec =
  | { kind: "today" }
  | { kind: "tomorrow" }
  | { kind: "weekday"; weekday: number; next: boolean };

export type Daypart = "morning" | "afternoon" | "evening";

export interface ParsedMeeting {
  /** The words before "with", or before the first day or time word: "Coffee", "Focus time", "meeting". */
  title: string;
  /** Each name or address typed after "with", in order, as typed. */
  people: string[];
  day: DaySpec | null;
  /** A clock time that was typed ("at 3:30pm"), in minutes. */
  time: number | null;
  daypart: Daypart | null;
  /** A length that was typed ("for 45 min", "1h"), in minutes. */
  duration: number | null;
  tokens: Token[];
}

interface Word {
  /** Lower case, with a trailing comma or full stop dropped. */
  norm: string;
  start: number;
  end: number;
  /** A comma came straight after this word: the end of one name in a list. */
  commaAfter: boolean;
}

const WEEKDAYS: Record<string, number> = {
  sunday: 0, sun: 0,
  monday: 1, mon: 1,
  tuesday: 2, tue: 2, tues: 2,
  wednesday: 3, wed: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4,
  friday: 5, fri: 5,
  saturday: 6, sat: 6,
};

const DAYPARTS: Record<string, Daypart> = { morning: "morning", afternoon: "afternoon", evening: "evening", tonight: "evening" };

/** Words that end a list of names: what follows them is about the meeting, not a person. */
const NAME_STOPS = new Set([
  "about", "re", "regarding", "to", "for", "at", "on", "in", "from", "by", "next", "this", "around", "between", "via",
]);
const NAME_JOINERS = new Set(["and", "&", "+"]);
const WITH_WORDS = new Set(["with", "w/"]);

// One word as typed, without spaces. A comma inside a word ("sam,priya") also splits it.
const WORD = /[^\s,]+/g;
// "10am", "10:30", "3:30pm", "9a", "15:00": hours, optional minutes, optional am/pm.
const CLOCK = /^(\d{1,2})(?::(\d{2}))?(am|pm|a|p)?$/;
// "45m", "30min", "1h", "1.5h", "2hrs", "90mins": a number fused to a unit.
const FUSED_LENGTH = /^(\d+(?:\.\d+)?)(m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/;
const NUMBER = /^\d+(?:\.\d+)?$/;
const UNIT_MINUTES: Record<string, number> = {
  m: 1, min: 1, mins: 1, minute: 1, minutes: 1,
  h: 60, hr: 60, hrs: 60, hour: 60, hours: 60,
};

export const MIN_DURATION = 15;
export const MAX_DURATION = 8 * 60;
export const DEFAULT_DURATION = 30;
export const STEP_MINUTES = 15;

function wordsOf(text: string): Word[] {
  const out: Word[] = [];
  for (const match of text.matchAll(WORD)) {
    const raw = match[0];
    const start = match.index ?? 0;
    // A full stop or other closing mark at the end belongs to the sentence, not the word.
    const trimmed = raw.replace(/[.;:!?]+$/, "");
    if (!trimmed) continue;
    const end = start + trimmed.length;
    out.push({ norm: trimmed.toLowerCase(), start, end, commaAfter: text[start + raw.length] === "," });
  }
  return out;
}

function clampDuration(minutes: number): number {
  const rounded = Math.round(minutes / STEP_MINUTES) * STEP_MINUTES;
  return Math.min(MAX_DURATION, Math.max(MIN_DURATION, rounded));
}

/** "10", "am" → 600. A bare hour from 1 to 7 is read as the afternoon, since meetings rarely start at 3 at night. */
function clockMinutes(hourText: string, minuteText: string | undefined, meridiem: string | undefined): number | null {
  let hour = Number(hourText);
  const minute = minuteText ? Number(minuteText) : 0;
  if (minute > 59) return null;
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    const pm = meridiem.startsWith("p");
    if (hour === 12) hour = pm ? 12 : 0;
    else if (pm) hour += 12;
  } else {
    if (hour > 23) return null;
    if (hour >= 1 && hour <= 7) hour += 12;
  }
  return hour * 60 + minute;
}

interface Match<T> {
  value: T;
  /** Words used, counting from the word the match was tried at. */
  length: number;
  /** Words at the front that are glue ("for", "at", "next") and are not coloured. */
  lead: number;
}

function matchDuration(words: Word[], i: number): Match<number> | null {
  const lead = words[i]?.norm === "for" ? 1 : 0;
  const a = words[i + lead]?.norm;
  const b = words[i + lead + 1]?.norm;
  const c = words[i + lead + 2]?.norm;
  if (!a) return null;
  const fused = FUSED_LENGTH.exec(a);
  if (fused) return { value: clampDuration(Number(fused[1]) * UNIT_MINUTES[fused[2]]), length: lead + 1, lead };
  if (NUMBER.test(a) && b && b in UNIT_MINUTES) {
    return { value: clampDuration(Number(a) * UNIT_MINUTES[b]), length: lead + 2, lead };
  }
  if ((a === "an" || a === "one") && (b === "hour" || b === "hr")) return { value: 60, length: lead + 2, lead };
  if (a === "half" && b === "an" && c === "hour") return { value: 30, length: lead + 3, lead };
  if (a === "half" && b === "hour") return { value: 30, length: lead + 2, lead };
  return null;
}

function matchTime(words: Word[], i: number): Match<number> | null {
  const hasAt = words[i]?.norm === "at" || words[i]?.norm === "@";
  const lead = hasAt ? 1 : 0;
  const a = words[i + lead]?.norm;
  const b = words[i + lead + 1]?.norm;
  if (!a) return null;
  if (a === "noon" || a === "midday") return { value: 12 * 60, length: lead + 1, lead };
  const clock = CLOCK.exec(a);
  if (!clock) return null;
  const [, hour, minute, fusedMeridiem] = clock;
  const spacedMeridiem = !fusedMeridiem && (b === "am" || b === "pm") ? b : undefined;
  // A bare number is a time only after "at" ("at 3"), or when written as a clock ("15:00").
  if (!fusedMeridiem && !spacedMeridiem && !minute && !hasAt) return null;
  const value = clockMinutes(hour, minute, fusedMeridiem ?? spacedMeridiem);
  if (value === null) return null;
  return { value, length: lead + (spacedMeridiem ? 2 : 1), lead };
}

function matchDay(words: Word[], i: number): Match<DaySpec> | null {
  const first = words[i]?.norm;
  if (!first) return null;
  if (first === "today" || first === "tonight") return { value: { kind: "today" }, length: 1, lead: 0 };
  if (first === "tomorrow" || first === "tmrw" || first === "tmr" || first === "tomorow") {
    return { value: { kind: "tomorrow" }, length: 1, lead: 0 };
  }
  const glue = first === "next" || first === "this" || first === "on" ? 1 : 0;
  const name = words[i + glue]?.norm;
  if (name && name in WEEKDAYS) {
    return { value: { kind: "weekday", weekday: WEEKDAYS[name], next: first === "next" }, length: glue + 1, lead: glue };
  }
  return null;
}

function capitalise(text: string): string {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}

/** Everything the card needs from the typed line. Pure: the same text always gives the same answer. */
export function parseMeeting(text: string): ParsedMeeting {
  const words = wordsOf(text);
  const used = new Array<boolean>(words.length).fill(false);
  const tokens: Token[] = [];
  let day: DaySpec | null = null;
  let time: number | null = null;
  let daypart: Daypart | null = null;
  let duration: number | null = null;

  const take = (i: number, match: Match<unknown>, kind: TokenKind) => {
    for (let k = i; k < i + match.length; k += 1) used[k] = true;
    const first = words[i + match.lead];
    const last = words[i + match.length - 1];
    tokens.push({ kind, start: first.start, end: last.end });
  };

  for (let i = 0; i < words.length; i += 1) {
    if (used[i]) continue;
    const length: Match<number> | null = duration === null ? matchDuration(words, i) : null;
    if (length) { duration = length.value; take(i, length, "duration"); i += length.length - 1; continue; }
    const clock: Match<number> | null = time === null ? matchTime(words, i) : null;
    if (clock) { time = clock.value; take(i, clock, "time"); i += clock.length - 1; continue; }
    const when: Match<DaySpec> | null = day === null ? matchDay(words, i) : null;
    if (when) { day = when.value; take(i, when, "day"); i += when.length - 1; continue; }
    const part = DAYPARTS[words[i].norm];
    if (part && daypart === null) {
      daypart = part;
      if (words[i].norm === "tonight" && day === null) day = { kind: "today" };
      take(i, { value: part, length: 1, lead: 0 }, "time");
    }
  }

  const withAt = words.findIndex((w, i) => !used[i] && WITH_WORDS.has(w.norm));
  const people: string[] = [];
  if (withAt !== -1) {
    used[withAt] = true;
    let current: Word[] = [];
    const close = () => {
      if (current.length === 0) return;
      const start = current[0].start;
      const end = current[current.length - 1].end;
      people.push(text.slice(start, end));
      tokens.push({ kind: "person", start, end });
      current = [];
    };
    for (let i = withAt + 1; i < words.length; i += 1) {
      const w = words[i];
      if (used[i] || NAME_STOPS.has(w.norm)) break;
      used[i] = true;
      if (NAME_JOINERS.has(w.norm)) { close(); continue; }
      // "with sam an" while "and" is still being typed: the half word is not part of Sam's name.
      const typingJoiner = current.length > 0 && w.end === text.length && "and".startsWith(w.norm) && w.norm !== "and";
      if (typingJoiner) break;
      current.push(w);
      // An address is a whole person on its own; so is a name followed by a comma.
      if (w.norm.includes("@") || w.commaAfter) close();
    }
    close();
  }

  // The title is what is left of the words before "with" (all of them without one) once the day, time and length
  // are taken out: "Focus time tomorrow morning for 2h" is called "Focus time".
  const titleWords = words
    .filter((w, i) => !used[i] && (withAt === -1 || i < withAt))
    .map((w) => text.slice(w.start, w.end));
  const title = capitalise(titleWords.join(" "));

  tokens.sort((a, b) => a.start - b.start);
  return { title, people, day, time, daypart, duration, tokens };
}

/** "Meeting with Sam & Priya": the typed title (or "Meeting") and the names, as the event will be called. */
export function eventTitle(title: string, names: string[]): string {
  const base = title || "Meeting";
  if (names.length === 0) return base;
  const listed = names.length === 1
    ? names[0]
    : `${names.slice(0, -1).join(", ")} & ${names[names.length - 1]}`;
  return `${base} with ${listed}`;
}

/** A typed name as it reads in a title before it is looked up: "jilles" → "Jilles". */
export function typedName(text: string): string {
  if (text.includes("@")) return text;
  return text.split(/\s+/).map(capitalise).join(" ");
}

export interface Segment {
  text: string;
  kind: TokenKind | null;
}

/** The text cut at its tokens, for drawing the coloured line. Joined back, the segments are the text. */
export function segmentsOf(text: string, tokens: Token[]): Segment[] {
  const out: Segment[] = [];
  let at = 0;
  for (const t of tokens) {
    if (t.start < at) continue;
    if (t.start > at) out.push({ text: text.slice(at, t.start), kind: null });
    out.push({ text: text.slice(t.start, t.end), kind: t.kind });
    at = t.end;
  }
  if (at < text.length) out.push({ text: text.slice(at), kind: null });
  return out;
}

// ── Days ────────────────────────────────────────────────────────────────

/** A calendar day with no time and no zone. Month is 1 to 12. */
export interface CalendarDay {
  year: number;
  month: number;
  day: number;
}

export function dayOf(moment: Date): CalendarDay {
  return { year: moment.getFullYear(), month: moment.getMonth() + 1, day: moment.getDate() };
}

function asUtc(d: CalendarDay): Date {
  return new Date(Date.UTC(d.year, d.month - 1, d.day));
}

export function addDays(d: CalendarDay, count: number): CalendarDay {
  const moved = asUtc(d);
  moved.setUTCDate(moved.getUTCDate() + count);
  return { year: moved.getUTCFullYear(), month: moved.getUTCMonth() + 1, day: moved.getUTCDate() };
}

export function weekdayOf(d: CalendarDay): number {
  return asUtc(d).getUTCDay();
}

export function daysBetween(from: CalendarDay, to: CalendarDay): number {
  return Math.round((asUtc(to).getTime() - asUtc(from).getTime()) / 86_400_000);
}

export function isoDay(d: CalendarDay): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.year}-${pad(d.month)}-${pad(d.day)}`;
}

/**
 * The day a spec means, seen from `today`. No day typed: tomorrow, or Monday when tomorrow is a weekend day. A
 * weekday on its own is the next one after today; "next Friday" is the one in the following week when this week's
 * Friday is still to come.
 */
export function resolveDay(spec: DaySpec | null, today: CalendarDay): CalendarDay {
  if (spec?.kind === "today") return today;
  if (spec?.kind === "tomorrow") return addDays(today, 1);
  if (spec?.kind === "weekday") {
    const ahead = ((spec.weekday - weekdayOf(today) + 7) % 7) || 7;
    const todayFromMonday = (weekdayOf(today) + 6) % 7;
    const sameWeek = todayFromMonday + ahead <= 6;
    return addDays(today, spec.next && sameWeek ? ahead + 7 : ahead);
  }
  const tomorrow = addDays(today, 1);
  const weekday = weekdayOf(tomorrow);
  if (weekday === 6) return addDays(tomorrow, 2);
  if (weekday === 0) return addDays(tomorrow, 1);
  return tomorrow;
}

const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEEKDAY_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The card's day header: { name: "Tomorrow", date: "30 Sep" }. */
export function dayHeading(d: CalendarDay, today: CalendarDay): { name: string; date: string } {
  const offset = daysBetween(today, d);
  const date = `${d.day} ${MONTH_SHORT[d.month - 1]}${d.year !== today.year ? ` ${d.year}` : ""}`;
  if (offset === 0) return { name: "Today", date };
  if (offset === 1) return { name: "Tomorrow", date };
  if (offset === -1) return { name: "Yesterday", date };
  if (offset > 1 && offset < 7) return { name: WEEKDAY_LONG[weekdayOf(d)], date };
  return { name: WEEKDAY_SHORT[weekdayOf(d)], date };
}

/** "Wed 30 Sep". */
export function shortDate(d: CalendarDay): string {
  return `${WEEKDAY_SHORT[weekdayOf(d)]} ${d.day} ${MONTH_SHORT[d.month - 1]}`;
}

// ── Times ───────────────────────────────────────────────────────────────

/** 690 → "11:30 AM". */
export function clockText(minutes: number): string {
  const wrapped = ((minutes % 1440) + 1440) % 1440;
  const hour24 = Math.floor(wrapped / 60);
  const minute = wrapped % 60;
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${String(minute).padStart(2, "0")} ${hour24 < 12 ? "AM" : "PM"}`;
}

/** The label over an hour line: 9, 10, 11, 12, 1, 2 … */
export function hourLabel(hour: number): string {
  const h = hour % 12;
  return String(h === 0 ? 12 : h);
}

/** 45 → "45 min", 60 → "1 h", 90 → "1 h 30". */
export function durationText(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest}` : `${hours} h`;
}

export function snapMinutes(minutes: number): number {
  return Math.round(minutes / STEP_MINUTES) * STEP_MINUTES;
}

export interface BusyBlock {
  start_min: number;
  end_min: number;
}

export function overlaps(start: number, end: number, busy: BusyBlock[]): boolean {
  return busy.some((b) => b.start_min < end && b.end_min > start);
}

export const DAY_START = 9 * 60;
export const DAY_END = 18 * 60;

const DAYPART_FROM: Record<Daypart, number> = { morning: DAY_START, afternoon: 13 * 60, evening: 17 * 60 };

export interface FreeTimesQuery {
  /** The busy time of everyone counted: the owner and each guest whose calendar could be read. */
  busy: BusyBlock[][];
  duration: number;
  /** Minutes since midnight now, when the day is today, so no time in the past is offered. */
  notBefore?: number | null;
  daypart?: Daypart | null;
  count?: number;
}

/**
 * The earliest times everyone is free, on half hours inside working hours, each at least an hour after the one
 * before so the choices are spread over the day. With a part of the day typed ("afternoon"), the search starts
 * there and falls back to the whole day when that part is full.
 */
export function freeTimes({ busy, duration, notBefore = null, daypart = null, count = 3 }: FreeTimesQuery): number[] {
  const all = busy.flat();
  const search = (from: number): number[] => {
    const out: number[] = [];
    const earliest = Math.max(from, notBefore === null ? 0 : Math.ceil(notBefore / 30) * 30);
    for (let start = earliest; start + duration <= DAY_END && out.length < count; start += 30) {
      if (out.length > 0 && start < out[out.length - 1] + 60) continue;
      if (!overlaps(start, start + duration, all)) out.push(start);
    }
    return out;
  };
  const preferred = daypart ? search(DAYPART_FROM[daypart]) : [];
  return preferred.length > 0 ? preferred : search(DAY_START);
}

/** "Asia/Kolkata" → "Kolkata"; "America/Argentina/Buenos_Aires" → "Buenos Aires". */
// Google still hands out some zones under their old city names; people know the cities by the current ones.
const RENAMED_CITIES: Record<string, string> = {
  Calcutta: "Kolkata",
  Saigon: "Ho Chi Minh City",
  Rangoon: "Yangon",
  Katmandu: "Kathmandu",
  Kiev: "Kyiv",
};

export function cityOf(zone: string): string {
  const last = zone.split("/").pop() ?? zone;
  return RENAMED_CITIES[last] ?? last.replace(/_/g, " ");
}
