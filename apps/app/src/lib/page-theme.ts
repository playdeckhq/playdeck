import { useSyncExternalStore } from "react";

export type PageTheme = "light" | "dark";

function readTheme(): PageTheme {
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

function watchTheme(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => observer.disconnect();
}

/**
 * The theme the page is drawn in right now. It is read from the attribute the stylesheet keys on, so a piece that
 * draws its own pixels (a canvas, say) changes in the same moment as everything the stylesheet colours.
 * The server cannot know the saved theme and answers "light", as the page's own first render does.
 */
export function usePageTheme(): PageTheme {
  return useSyncExternalStore(watchTheme, readTheme, () => "light");
}
