"use client";

import { useEffect, useSyncExternalStore } from "react";

// The app is drawn for a window as wide as the app preview on the website (1220). In a larger or smaller window
// everything is scaled together, so the sidebar, the thread and the panel keep the preview's proportions instead
// of the columns stretching while the type stays small.
const DESIGN_WIDTH = 1220;
// The preview's frame is 720 tall, but a browser window loses height to its toolbars, and the thread scrolls
// anyway. Below this height the scale gives way, so the sidebar's items still fit without scrolling.
const DESIGN_HEIGHT = 640;
// Below this the type gets too small to read.
const MIN_SCALE = 0.8;
// A window with room to spare draws the app a little larger, never more than this. Most of the app's sentences
// are 12 to 12.5px, which read as too small at the browser's own size; this brings them to about 13.5px. The cap
// was 1.5 at first: that filled a laptop window at about 1.2 and looked zoomed in next to the replica, which is
// drawn at its natural size.
const MAX_SCALE = 1.08;
// Below this the app switches to its phone layout, which is already drawn for small screens.
const PHONE_WIDTH = 900;

// Told when the zoom changes, so a component that reads it (usePageZoom) draws again with the new one.
const zoomListeners = new Set<() => void>();

function subscribeToZoom(onChange: () => void): () => void {
  zoomListeners.add(onChange);
  return () => {
    zoomListeners.delete(onChange);
  };
}

function tellZoomListeners(): void {
  for (const listener of zoomListeners) listener();
}

/** The zoom the app is drawn at right now. Measurements from getBoundingClientRect are in zoomed pixels. */
export function pageZoom(): number {
  if (typeof document === "undefined") return 1;
  const zoom = parseFloat(document.documentElement.style.zoom);
  return Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
}

/**
 * The zoom the app is drawn at, kept current as the window is resized. For code that turns the pointer's movement
 * (zoomed pixels) into a position on the page (the page's own pixels), such as a window being dragged.
 */
export function usePageZoom(): number {
  return useSyncExternalStore(subscribeToZoom, pageZoom, () => 1);
}

/**
 * Scales the whole page to the window while the calling screen is mounted, and undoes it when it goes. CSS `zoom`
 * also scales `100vh`, so the window's size in unzoomed pixels is published as `--app-vh` and `--app-vw` for the rules sized to it.
 * The app's shell floats inside the window as a card and sets those two again as the card's own size, which it
 * works out from `--win-vh` and `--win-vw`: the same numbers under names nothing overrides.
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
      root.style.setProperty("--win-vh", `${height / scale}px`);
      root.style.setProperty("--win-vw", `${width / scale}px`);
      tellZoomListeners();
    };
    apply();
    window.addEventListener("resize", apply);
    return () => {
      window.removeEventListener("resize", apply);
      root.style.zoom = "";
      root.style.removeProperty("--app-vh");
      root.style.removeProperty("--app-vw");
      root.style.removeProperty("--win-vh");
      root.style.removeProperty("--win-vw");
      tellZoomListeners();
    };
  }, []);
}
