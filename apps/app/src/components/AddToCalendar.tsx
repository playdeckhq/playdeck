"use client";

import { CalendarPlus } from "@/components/ui/icons";
import { icsFileName, meetingIcs } from "@/lib/ics";

interface AddToCalendarProps {
  taskId: string;
  title: string;
  start: string;
  end: string;
  /** The other person, named in the event's notes. */
  otherName?: string;
  location?: string;
  className?: string;
}

/**
 * A confirmed meeting as a file the owner adds to whatever calendar they use, for when no calendar is connected.
 * A plain link to a data address, so it works without script, opens straight in Calendar on a phone, and is
 * keyboard reachable like any other link.
 */
export default function AddToCalendar({ taskId, title, start, end, otherName, location, className }: AddToCalendarProps) {
  const ics = meetingIcs({
    uid: `${taskId}@playdeck.co`,
    title,
    start,
    end,
    description: otherName ? `Meeting with ${otherName}, arranged on Playdeck.` : "Arranged on Playdeck.",
    location,
  });
  if (ics === null) return null;
  return (
    <a
      className={className}
      href={`data:text/calendar;charset=utf-8,${encodeURIComponent(ics)}`}
      download={icsFileName(title)}
    >
      <CalendarPlus size={14} aria-hidden="true" />
      Add to calendar
    </a>
  );
}
