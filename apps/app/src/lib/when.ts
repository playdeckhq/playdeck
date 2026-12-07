const CLOCK = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const DAY = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });

/**
 * A time as a list shows it: the clock ("09:14") for today, the date ("6 Dec") for any other day. Twenty-four hours,
 * so a column of them lines up. Null when the text is not a time.
 */
export function whenOf(iso: string | null | undefined, now: Date = new Date()): string | null {
  if (!iso) return null;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  return at.toDateString() === now.toDateString() ? CLOCK.format(at) : DAY.format(at);
}
