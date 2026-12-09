/**
 * Where the windows of the agent's desktop sit: sizes in pixels worked out from the size of the desktop, so the
 * same layout holds in the page and on the full screen. Nothing here draws.
 */
import type { DeskApp } from "./agent-desktop";

export interface Size {
  w: number;
  h: number;
}

export interface Rect extends Size {
  x: number;
  y: number;
}

interface WindowKind {
  /** The app puts its own controls in the window's bar, which is then the taller kind. */
  tall: boolean;
  /** False when the app names itself in its bar (a folder's name, a page's address). */
  showTitle: boolean;
  /** The smallest the window is drawn, in pixels. */
  min: Size;
  /** Where it opens, as shares of the room above the dock. */
  frame: Rect;
}

// Opened one after another, as a job of the agent opens them, the windows stand almost side by side, so all of
// the job can be read at its end: the terminal top left, the browser beside it, files and mail below them, the
// conversation down the right edge. Only the mail reaches a little over the browser. The minimums stay under
// those shares at the desktop's width inside the page (about 1,000px), or a window grows into its neighbour.
export const WINDOWS: Readonly<Record<DeskApp, WindowKind>> = {
  chat: { tall: false, showTitle: true, min: { w: 280, h: 300 }, frame: { x: 0.745, y: 0.025, w: 0.245, h: 0.95 } },
  terminal: { tall: false, showTitle: true, min: { w: 300, h: 200 }, frame: { x: 0.012, y: 0.025, w: 0.305, h: 0.45 } },
  files: { tall: true, showTitle: false, min: { w: 360, h: 230 }, frame: { x: 0.026, y: 0.5, w: 0.362, h: 0.475 } },
  browser: { tall: true, showTitle: false, min: { w: 420, h: 260 }, frame: { x: 0.327, y: 0.012, w: 0.408, h: 0.52 } },
  mail: { tall: false, showTitle: true, min: { w: 360, h: 240 }, frame: { x: 0.396, y: 0.465, w: 0.34, h: 0.51 } },
  schedules: { tall: false, showTitle: true, min: { w: 340, h: 240 }, frame: { x: 0.24, y: 0.1, w: 0.36, h: 0.62 } },
  // Offset from Schedules, so the two opened together do not sit exactly one over the other.
  workflows: { tall: false, showTitle: true, min: { w: 340, h: 240 }, frame: { x: 0.3, y: 0.06, w: 0.38, h: 0.62 } },
  // Beside Workflows, a little lower, so the two opened together stay apart.
  market: { tall: false, showTitle: true, min: { w: 360, h: 260 }, frame: { x: 0.36, y: 0.1, w: 0.36, h: 0.62 } },
  record: { tall: true, showTitle: true, min: { w: 480, h: 240 }, frame: { x: 0.14, y: 0.14, w: 0.52, h: 0.64 } },
};

/** The rect moved and shrunk, if it must be, so that all of it is on the desktop. */
export function keptInside(rect: Rect, area: Size): Rect {
  const w = Math.min(rect.w, area.w);
  const h = Math.min(rect.h, area.h);
  return { w, h, x: Math.min(Math.max(0, rect.x), area.w - w), y: Math.min(Math.max(0, rect.y), area.h - h) };
}

/** The room windows open in: the desktop without the strip the dock stands on. */
export function roomAbove(area: Size, dockHeight: number): Size {
  return { w: area.w, h: Math.max(0, area.h - dockHeight) };
}

/** Where an app's window opens before anyone has moved it. */
export function openingRect(app: DeskApp, area: Size, dockHeight: number): Rect {
  const room = roomAbove(area, dockHeight);
  const { frame, min } = WINDOWS[app];
  return keptInside(
    {
      x: Math.round(frame.x * room.w),
      y: Math.round(frame.y * room.h),
      w: Math.max(min.w, Math.round(frame.w * room.w)),
      h: Math.max(min.h, Math.round(frame.h * room.h)),
    },
    room,
  );
}

/** A zoomed window fills the room above the dock. */
export function zoomedRect(area: Size, dockHeight: number): Rect {
  return { x: 0, y: 0, ...roomAbove(area, dockHeight) };
}

/** The smallest a window may be dragged to here: its own minimum, or the whole desktop when that is smaller. */
export function smallest(app: DeskApp, area: Size): Size {
  const { min } = WINDOWS[app];
  return { w: Math.min(min.w, area.w), h: Math.min(min.h, area.h) };
}
