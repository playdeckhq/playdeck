import { AbilityError } from './trouble.js';
import { zoneOf } from './when.js';

// Finding a time that suits two owners. All of it is arithmetic on times: no model reads or writes any of it, so
// nothing another replica sends can steer anything here. One replica offers a few of its owner's free times, the other
// says which of them suit its own owner, and the earliest time both have is the meeting.

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
// Meetings start on the hour or the half hour.
const STEP = 30 * MINUTE;
// Nobody is booked into the next few hours, and nothing is looked for past a week.
const NOTICE = 3 * 60 * MINUTE;
const AHEAD = 7 * DAY;
// An answer may come a little after the offer was made, so the one who answers allows a day more.
const ANSWER_AHEAD = AHEAD + DAY;
// The other replica is shown some times of each day, never the whole of the owner's free time.
const PER_DAY = 6;
export const MAX_OFFERED = 30;
// Stretches inside the hours that are never free, such as a lunch: at most this many.
const MAX_NOT = 20;
const LEAST_MINUTES = 10;
const MOST_MINUTES = 120;

// When an owner takes meetings: weekdays by their ISO number (1 Monday to 7 Sunday) and two times on their own clock.
// `not` lists stretches of a weekday inside those hours that are never free: { day, from, to }.
export const DEFAULT_HOURS = { days: [1, 2, 3, 4, 5], from: '09:00', to: '17:00', not: [] };
// A time on a 24-hour clock: two digits, a colon, two digits.
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
// The weekday names Intl gives for en-GB, in ISO order.
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const minutesOf = (clock) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));

const isDay = (d) => Number.isInteger(d) && d >= 1 && d <= 7;
const isStretch = (from, to) => [from, to].every((clock) => typeof clock === 'string' && CLOCK.test(clock)) && minutesOf(to) - minutesOf(from) >= LEAST_MINUTES;

export function checkHours(value) {
  const { days, from, to, not = [] } = value ?? {};
  if (!Array.isArray(days) || !days.length || days.length > 7 || !days.every(isDay)) throw new AbilityError('the days are numbers from 1 (Monday) to 7 (Sunday)');
  if (!isStretch(from, to)) throw new AbilityError('the hours are written like 09:00, the last after the first');
  if (!Array.isArray(not) || not.length > MAX_NOT || !not.every((n) => isDay(n?.day) && isStretch(n.from, n.to))) throw new AbilityError('a stretch that is never free is a day and two times, like 12:00 and 13:00');
  return { days: [...new Set(days)].sort((a, b) => a - b), from, to, not: not.map((n) => ({ day: n.day, from: n.from, to: n.to })) };
}

export function checkMinutes(value) {
  const minutes = Number(value);
  if (!Number.isInteger(minutes) || minutes < LEAST_MINUTES || minutes > MOST_MINUTES || minutes % 5 !== 0) {
    throw new AbilityError(`a meeting is ${LEAST_MINUTES} to ${MOST_MINUTES} minutes, in steps of 5`);
  }
  return minutes;
}

// A time as the other replica must write it: exactly what toISOString gives, so two spellings of one moment cannot
// pass as two times.
function moment(value) {
  const date = typeof value === 'string' ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) && date.toISOString() === value ? date : null;
}

export function checkStart(value) {
  if (!moment(value)) throw new AbilityError('a time is written like 2026-12-03T11:30:00.000Z');
  return value;
}

// The offered times, or what the other side said yes to: a short list of moments, each once.
export function checkSlots(value) {
  if (!Array.isArray(value) || value.length > MAX_OFFERED || !value.every(moment)) throw new AbilityError(`up to ${MAX_OFFERED} times, each written like 2026-12-03T11:30:00.000Z`);
  return [...new Set(value)].sort();
}

const formats = new Map();
function clockIn(zone) {
  if (!formats.has(zone)) {
    formats.set(zone, new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }));
  }
  return formats.get(zone);
}

// The owner's own weekday, date and minutes past midnight at a moment.
function local(date, zone) {
  const parts = Object.fromEntries(clockIn(zoneOf(zone)).formatToParts(date).map(({ type, value }) => [type, value]));
  return { weekday: WEEKDAYS.indexOf(parts.weekday) + 1, day: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

function inHours(start, minutes, zone, hours) {
  const { weekday, minutes: from } = local(start, zone);
  const to = from + minutes;
  if (!hours.days.includes(weekday) || from < minutesOf(hours.from) || to > minutesOf(hours.to)) return false;
  return !(hours.not ?? []).some((n) => n.day === weekday && from < minutesOf(n.to) && to > minutesOf(n.from));
}

// `busy` is a list of { start, end } as moments. Two meetings that only touch do not clash.
function isFree(start, minutes, busy) {
  const from = start.getTime();
  const to = from + minutes * MINUTE;
  return !busy.some((b) => from < new Date(b.end).getTime() && to > new Date(b.start).getTime());
}

// Every start in the week ahead at which the owner is free for that long, inside their meeting hours.
export function freeTimes({ now, zone, hours, busy = [], minutes }) {
  const times = [];
  const first = Math.ceil((now.getTime() + NOTICE) / STEP) * STEP;
  for (let at = first; at <= now.getTime() + AHEAD; at += STEP) {
    const start = new Date(at);
    if (inHours(start, minutes, zone, hours) && isFree(start, minutes, busy)) times.push(start.toISOString());
  }
  return times;
}

// A few from each of the owner's days, spread over the day: the first, the last and some between.
export function offer(times, zone) {
  const days = new Map();
  for (const time of times) {
    const { day } = local(new Date(time), zone);
    days.set(day, [...(days.get(day) ?? []), time]);
  }
  const spread = (list) => (list.length <= PER_DAY ? list : Array.from({ length: PER_DAY }, (_, i) => list[Math.round((i * (list.length - 1)) / (PER_DAY - 1))]));
  return [...days.values()].flatMap(spread).slice(0, MAX_OFFERED);
}

// Of the times another replica offered, the ones that suit this owner. Times that are past, too far off, outside the
// owner's hours or taken are left out without a word about why: the reason would say what the owner is doing.
export function suiting({ slots, now, zone, hours, busy = [], minutes }) {
  return slots.filter((slot) => {
    const start = new Date(slot);
    const ahead = start.getTime() - now.getTime();
    return ahead > 0 && ahead <= ANSWER_AHEAD && inHours(start, minutes, zone, hours) && isFree(start, minutes, busy);
  });
}

// The earliest time both said. What the other side names beyond the offer is not taken: it was never checked here.
export function agreed(offered, theirs) {
  const mine = new Set(offered);
  return [...theirs].filter((time) => mine.has(time)).sort()[0] ?? null;
}

// A meeting already set, as a stretch of time that is taken.
export const taken = ({ start, minutes }) => ({ start, end: new Date(new Date(start).getTime() + minutes * MINUTE).toISOString() });
