"use client";

import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import {
  DAY_END,
  DAY_START,
  STEP_MINUTES,
  clockText,
  hourLabel,
  snapMinutes,
  type BusyBlock,
} from "@/lib/meeting-parse";
import { PersonFace } from "./PersonFace";

export interface TimelineRow {
  key: string;
  name: string;
  sub: string;
  avatarSrc: string | null;
  /** "loading": not read yet; "unreadable": no busy times to show (not shared, no calendar, not connected). */
  state: "ok" | "loading" | "unreadable";
  busy: BusyBlock[];
  /** The typed name is still being looked up: the face is the at-work mark. */
  lookingUp: boolean;
}

interface MeetingTimelineProps {
  rows: TimelineRow[];
  start: number | null;
  duration: number;
  clash: boolean;
  onStartChange: (start: number) => void;
  onNudge: (minutes: number) => void;
}

/** The hours drawn: 9 AM to 6 PM, widened to whole hours round a meeting that is set outside them. */
function rangeOf(start: number | null, duration: number): { from: number; to: number } {
  if (start === null) return { from: DAY_START, to: DAY_END };
  return {
    from: Math.max(0, Math.min(DAY_START, Math.floor(start / 60) * 60)),
    to: Math.min(24 * 60, Math.max(DAY_END, Math.ceil((start + duration) / 60) * 60)),
  };
}

const percent = (value: number) => `${value * 100}%`;

/**
 * One lane per person with their busy time in grey, and the meeting as a band across every lane. The band is
 * dragged to move it, in quarter hours; pressing on an empty part of a lane moves it there. With the lanes focused,
 * the arrow keys move it too.
 */
export function MeetingTimeline({ rows, start, duration, clash, onStartChange, onNudge }: MeetingTimelineProps) {
  const lanesRef = useRef<HTMLDivElement>(null);
  // Where in the band the pointer took hold, in minutes from its start, while a drag is on.
  const grip = useRef<number | null>(null);
  const [dragging, setDragging] = useState(false);

  const { from, to } = rangeOf(start, duration);
  const span = to - from;
  const hours = Array.from({ length: (to - from) / 60 + 1 }, (_, i) => from / 60 + i);

  const minuteAt = (clientX: number): number => {
    const rect = lanesRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return from;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return from + ratio * span;
  };
  const place = (minute: number) => {
    const next = Math.min(to - duration, Math.max(from, snapMinutes(minute)));
    if (next !== start) onStartChange(next);
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const at = minuteAt(event.clientX);
    const onBand = start !== null && at >= start && at <= start + duration;
    grip.current = onBand && start !== null ? at - start : duration / 2;
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
    place(at - grip.current);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (grip.current === null) return;
    place(minuteAt(event.clientX) - grip.current);
  };
  const endDrag = () => {
    grip.current = null;
    setDragging(false);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      onNudge(event.key === "ArrowLeft" ? -STEP_MINUTES : STEP_MINUTES);
    }
  };

  const bandState = clash ? "is-clash" : "is-ok";
  // One cell per hour, each drawing its own left edge, so the lanes show a line on every hour.
  const hourGrid = { backgroundSize: `${100 / (span / 60)}% 100%` };

  return (
    <div className="sch-timeline">
      <div className="sch-heads">
        <div className="sch-hours-spacer" />
        {rows.map((row) => (
          <div key={row.key} className="sch-head">
            <PersonFace name={row.name} src={row.avatarSrc} waiting={row.lookingUp} />
            <div className="sch-head-text">
              <span className="sch-head-name">{row.name}</span>
              <span className="sch-head-sub">{row.sub}</span>
            </div>
          </div>
        ))}
      </div>
      <div className="sch-track">
        <div className="sch-hours" aria-hidden="true">
          {hours.map((hour) => (
            <span key={hour} style={{ left: percent((hour * 60 - from) / span) }}>
              {hourLabel(hour)}
            </span>
          ))}
        </div>
        <div
          ref={lanesRef}
          className={`sch-lanes${dragging ? " is-dragging" : ""}`}
          role="slider"
          tabIndex={0}
          aria-label="Meeting start"
          aria-valuemin={from}
          aria-valuemax={to - duration}
          aria-valuenow={start ?? undefined}
          aria-valuetext={start === null ? "No time picked" : clockText(start)}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onKeyDown={onKeyDown}
        >
          {rows.map((row) => (
            <div key={row.key} className={`sch-lane${row.state === "unreadable" ? " is-unreadable" : ""}`} style={row.state === "unreadable" ? undefined : hourGrid}>
              {row.state === "ok" &&
                row.busy
                  .filter((block) => block.end_min > from && block.start_min < to)
                  .map((block) => {
                    const left = (Math.max(block.start_min, from) - from) / span;
                    const width = (Math.min(block.end_min, to) - Math.max(block.start_min, from)) / span;
                    return (
                      <span
                        key={`${block.start_min}-${block.end_min}`}
                        className="sch-busy"
                        style={{ left: percent(left), width: percent(width) }}
                      />
                    );
                  })}
            </div>
          ))}
          {start !== null && (
            <div
              className={`sch-band ${bandState}`}
              style={{ left: percent((start - from) / span), width: percent(duration / span) }}
            >
              <span className="sch-pill">{clockText(start)}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
