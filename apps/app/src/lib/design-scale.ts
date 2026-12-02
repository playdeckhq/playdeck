"use client";

import { useEffect } from "react";

// The app is drawn for a window as wide as the app preview on the website (1220). In a larger or smaller window
// everything is scaled together, so the sidebar, the thread and the panel keep the preview's proportions instead
// of the columns stretching while the type stays small.
const DESIGN_WIDTH = 1220;
// The preview's frame is 720 tall, but a browser window loses height to its toolbars, and the thread scrolls
// anyway. Below this height the scale gives way, so the sidebar's items still fit without scrolling.
const DESIGN_HEIGHT = 640;
// Below this the type gets too small to read. It is never drawn larger than the browser's own size: enlarged to fill
// a laptop window it looked zoomed in next to the replica, which is drawn at its natural size.
const MIN_SCALE = 0.8;
const MAX_SCALE = 1;
// Below this the app switches to its phone layout, which is already drawn for small screens.
const PHONE_WIDTH = 900;

/** The zoom the app is drawn at right now. Measurements from getBoundingClientRect are in zoomed pixels. */
export function pageZoom(): number {
  if (typeof document === "undefined") return 1;
  const zoom = parseFloat(document.documentElement.style.zoom);
  return Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
}

/**
 * Scales the whole page to the window while the calling screen is mounted, and undoes it when it goes. CSS `zoom`
 * also scales `100vh`, so the window's size in unzoomed pixels is published as `--app-vh` and `--app-vw` for the rules sized to it.
 */
export function useDesignScale(): void {
  useEffect(() => {
    const root = document.documentElement;
    const apply = () => {
      const { innerWidth: width, innerHeight: height } = window;
      const scale =
        width < PHONE_WIDTH
          ? 1
          : Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.min(width / DESIGN_WIDTH, height / DESIGN_HEIGHT)));
      root.style.zoom = scale === 1 ? "" : scale.toFixed(4);
      root.style.setProperty("--app-vh", `${height / scale}px`);
      root.style.setProperty("--app-vw", `${width / scale}px`);
    };
    apply();
    window.addEventListener("resize", apply);
    return () => {
      window.removeEventListener("resize", apply);
      root.style.zoom = "";
      root.style.removeProperty("--app-vh");
      root.style.removeProperty("--app-vw");
    };
  }, []);
}
