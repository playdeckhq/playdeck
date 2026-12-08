import assert from "node:assert/strict";
import test from "node:test";

import { DESK_APPS } from "./agent-desktop";
import { WINDOWS, keptInside, openingRect, smallest, zoomedRect } from "./agent-desktop-layout";

const DOCK = 64;

test("every window opens wholly on the desktop and above the dock, in the page and on a full screen", () => {
  for (const area of [{ w: 1198, h: 566 }, { w: 1470, h: 760 }, { w: 2560, h: 1300 }]) {
    for (const app of DESK_APPS) {
      const rect = openingRect(app, area, DOCK);
      assert.ok(rect.x >= 0 && rect.y >= 0, `${app} starts on the desktop at ${area.w}`);
      assert.ok(rect.x + rect.w <= area.w, `${app} ends on the desktop at ${area.w}`);
      assert.ok(rect.y + rect.h <= area.h - DOCK, `${app} ends above the dock at ${area.w}`);
      assert.ok(rect.w >= WINDOWS[app].min.w && rect.h >= WINDOWS[app].min.h, `${app} is no smaller than its minimum at ${area.w}`);
    }
  }
});

test("on a desktop smaller than a window's minimum the window is the size of the desktop", () => {
  const area = { w: 360, h: 420 };
  const rect = openingRect("mail", area, DOCK);
  assert.deepEqual(rect, { x: 0, y: 116, w: 360, h: 240 });
  assert.deepEqual(smallest("mail", area), { w: 360, h: 240 });
});

test("at the desktop's width inside the page, side-by-side windows do not grow into each other", () => {
  const area = { w: 1060, h: 600 };
  const right = (app: "terminal" | "files") => {
    const rect = openingRect(app, area, DOCK);
    return rect.x + rect.w;
  };
  assert.ok(right("terminal") <= openingRect("browser", area, DOCK).x, "the terminal stops before the browser");
  assert.ok(right("files") <= openingRect("mail", area, DOCK).x, "files stops before the mail");
  const mail = openingRect("mail", area, DOCK);
  assert.ok(mail.x + mail.w <= openingRect("chat", area, DOCK).x, "the mail stops before the conversation");
});

test("a window left outside after the desktop shrank is brought back in, keeping its size when it fits", () => {
  assert.deepEqual(keptInside({ x: 900, y: 500, w: 400, h: 300 }, { w: 1000, h: 600 }), { x: 600, y: 300, w: 400, h: 300 });
  assert.deepEqual(keptInside({ x: -20, y: -5, w: 400, h: 300 }, { w: 1000, h: 600 }), { x: 0, y: 0, w: 400, h: 300 });
});

test("a zoomed window fills the desktop down to the dock", () => {
  assert.deepEqual(zoomedRect({ w: 1200, h: 600 }, DOCK), { x: 0, y: 0, w: 1200, h: 536 });
});
