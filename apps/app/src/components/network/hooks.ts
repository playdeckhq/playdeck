"use client";

import { useCallback, useEffect, useState } from "react";
import { messageOf } from "@/lib/concordium";

interface Polled<T> {
  data: T | null;
  /** The last read's failure. The last good answer stays in `data` meanwhile. */
  error: string | null;
  reload: () => void;
}

/**
 * Reads `load` now, then every `everyMs` while the tab is visible, and again as soon as it becomes visible.
 * `load` must keep its identity between renders (a module-level function), or the reads restart every render.
 */
export function usePolled<T>(load: () => Promise<T>, everyMs: number): Polled<T> {
  const [state, setState] = useState<{ data: T | null; error: string | null }>({ data: null, error: null });
  const [turn, setTurn] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const read = () => {
      if (document.visibilityState === "hidden") return;
      load()
        .then((data) => {
          if (!cancelled) setState({ data, error: null });
        })
        .catch((cause: unknown) => {
          console.warn("a network page read failed", cause);
          if (!cancelled) setState((previous) => ({ data: previous.data, error: messageOf(cause) }));
        });
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") read();
    };

    read();
    const timer = window.setInterval(read, everyMs);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load, everyMs, turn]);

  const reload = useCallback(() => setTurn((current) => current + 1), []);
  return { ...state, reload };
}

/** The current time, moved on every `everyMs`, for countdowns and "4 min ago". */
export function useNow(everyMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), everyMs);
    return () => window.clearInterval(timer);
  }, [everyMs]);
  return now;
}
