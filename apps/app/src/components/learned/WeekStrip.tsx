import type { TimelineKind, WeekCounts } from "@/lib/learned";

// A column shows this many marks; more are written as a number, so a busy day never pushes the strip taller.
const MARKS_PER_DAY = 8;
const KIND_ORDER: TimelineKind[] = ["lesson", "fact", "correction", "forget", "edit"];
const KIND_WORDS: Record<TimelineKind, [one: string, many: string]> = {
  lesson: ["new lesson", "new lessons"],
  fact: ["new fact", "new facts"],
  correction: ["correction", "corrections"],
  forget: ["fact forgotten", "facts forgotten"],
  edit: ["draft you edited", "drafts you edited"],
};
const WEEKDAY = new Intl.DateTimeFormat(undefined, { weekday: "short" });

function countFor(kind: TimelineKind, counts: WeekCounts): number {
  switch (kind) {
    case "lesson":
      return counts.lessons_new;
    case "fact":
      return counts.facts_new;
    case "correction":
      return counts.facts_corrected;
    case "forget":
      return counts.facts_forgotten;
    case "edit":
      return counts.drafts_edited;
  }
}

function startOfDay(moment: Date): number {
  return new Date(moment).setHours(0, 0, 0, 0);
}

/** The last seven days, one column each, with a mark for everything learned, corrected or forgotten that day. */
export default function WeekStrip({
  until,
  timeline,
  counts,
}: {
  until: string;
  timeline: { at: string; kind: TimelineKind }[];
  counts: WeekCounts;
}) {
  const today = startOfDay(new Date(until));
  const days = Array.from({ length: 7 }, (_, index) => {
    const day = new Date(today);
    day.setDate(day.getDate() - (6 - index));
    return day;
  });
  const marksOf = (day: Date) =>
    timeline
      .filter((event) => startOfDay(new Date(event.at)) === day.getTime())
      .sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));

  return (
    <div className="lrn-week">
      <ol className="lrn-days" aria-label="The last seven days">
        {days.map((day, dayIndex) => {
          const marks = marksOf(day);
          const isToday = day.getTime() === today;
          return (
            <li key={day.getTime()} className={isToday ? "is-today" : undefined}>
              <span className="lrn-marks" aria-hidden="true">
                {marks.slice(0, MARKS_PER_DAY).map((mark, markIndex) => (
                  <i
                    key={`${mark.at}-${markIndex}`}
                    className={`lrn-bead lrn-bead--${mark.kind}`}
                    style={{ animationDelay: `${dayIndex * 40 + markIndex * 30}ms` }}
                  />
                ))}
                {marks.length > MARKS_PER_DAY && <b>+{marks.length - MARKS_PER_DAY}</b>}
              </span>
              <span className="lrn-day">
                {isToday ? "Today" : WEEKDAY.format(day)}
                <small>{day.getDate()}</small>
              </span>
              <span className="sr-only">
                {marks.length === 0 ? "nothing" : `${marks.length} ${marks.length === 1 ? "change" : "changes"}`}
              </span>
            </li>
          );
        })}
      </ol>
      <ul className="lrn-legend">
        {KIND_ORDER.map((kind) => {
          const count = countFor(kind, counts);
          return (
            <li key={kind} className={count === 0 ? "is-zero" : undefined}>
              <i className={`lrn-bead lrn-bead--${kind}`} aria-hidden="true" />
              <b>{count}</b> {KIND_WORDS[kind][count === 1 ? 0 : 1]}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
