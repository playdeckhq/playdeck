"use client";

import { useRef, type CSSProperties, type PointerEvent, type ReactNode } from "react";
import { X } from "lucide-react";

import type { DeskApp } from "@/lib/agent-desktop";

export interface Offset {
  x: number;
  y: number;
}

interface DeskWindowProps {
  app: DeskApp;
  title: string;
  /** A second line in the title bar: the folder, the address, the state. */
  detail?: string;
  icon: ReactNode;
  /** Where the window sits before anyone moves it, as CSS percentages of the desktop. */
  frame: { left: string; top: string; width: string; height: string };
  offset: Offset;
  /** 0 for the window at the back; the highest is in front. */
  depth: number;
  isFront: boolean;
  onFocus: () => void;
  onMove: (offset: Offset) => void;
  onClose: () => void;
  children: ReactNode;
}

// How much of a window must stay on the desktop when it is dragged to an edge, so its title bar can be caught again.
const KEEP_VISIBLE_PX = 72;

/** One window on the agent's desktop: dragged by its title bar, brought forward by a press anywhere on it. */
export function DeskWindow({ app, title, detail, icon, frame, offset, depth, isFront, onFocus, onMove, onClose, children }: DeskWindowProps) {
  const drag = useRef<{ pointer: number; startX: number; startY: number; from: Offset; box: DOMRect; area: DOMRect } | null>(null);

  const startDrag = (event: PointerEvent<HTMLDivElement>) => {
    // A press on the close button is a press on a button, not the start of a drag.
    if (event.button !== 0 || (event.target as HTMLElement).closest("button")) return;
    const box = event.currentTarget.parentElement?.getBoundingClientRect();
    const area = event.currentTarget.closest(".dk-surface")?.getBoundingClientRect();
    if (!box || !area) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointer: event.pointerId, startX: event.clientX, startY: event.clientY, from: offset, box, area };
  };

  const moveDrag = (event: PointerEvent<HTMLDivElement>) => {
    const held = drag.current;
    if (held === null || held.pointer !== event.pointerId) return;
    const dx = event.clientX - held.startX;
    const dy = event.clientY - held.startY;
    // The title bar never leaves the top of the desktop, and a strip of the window stays inside every other edge.
    const minX = held.area.left - held.box.right + KEEP_VISIBLE_PX;
    const maxX = held.area.right - held.box.left - KEEP_VISIBLE_PX;
    const minY = held.area.top - held.box.top;
    const maxY = held.area.bottom - held.box.top - KEEP_VISIBLE_PX / 2;
    onMove({
      x: held.from.x + Math.min(maxX, Math.max(minX, dx)),
      y: held.from.y + Math.min(maxY, Math.max(minY, dy)),
    });
  };

  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointer === event.pointerId) drag.current = null;
  };

  const style: CSSProperties = { ...frame, zIndex: 10 + depth, transform: `translate(${offset.x}px, ${offset.y}px)` };

  return (
    <section
      className={isFront ? "dk-win is-front" : "dk-win"}
      data-app={app}
      style={style}
      role="group"
      aria-label={title}
      onPointerDown={onFocus}
    >
      <div className="dk-win-bar" onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={endDrag}>
        <span className="dk-tile" aria-hidden="true">
          {icon}
        </span>
        <b>{title}</b>
        {detail && <span className="dk-win-detail">{detail}</span>}
        <button type="button" className="dk-win-close" onClick={onClose} aria-label={`Close ${title}`}>
          <X size={14} />
        </button>
      </div>
      <div className="dk-win-body">{children}</div>
    </section>
  );
}
