"use client";

import { useEffect, useRef, type Dispatch, type RefObject } from "react";

import {
  ACTIVITY_PAGE_SIZE,
  MAX_CATCH_UP_PAGES,
  afterRestart,
  catchUp,
  endQuietTurns,
  isRestart,
  pollDelay,
  readActivityPage,
  readFromStart,
  takePage,
  type ActivityPage,
  type FeedBook,
  type Step,
} from "@/lib/agent-activity";
import { getActivity } from "@/lib/agent-console";
import type { DeskAction } from "@/lib/agent-desktop";
import { ApiError } from "@/lib/api";

/**
 * Reads the agent's activity feed while the page is in view and puts it on the desktop: every second while a turn
 * runs, every few seconds otherwise, more slowly after errors, not at all while the page is hidden. The first read
 * catches up from the start of the feed. An API without the feed answers 404, and the desktop then goes on for this
 * visit as it did before the feed.
 *
 * `book` is shared with the page, which notes its own turns in it before it sends them (lib/agent-activity.ts).
 * `isOwnBusy` says the page's own turn is running. `onTurnEnded` is called after a turn started elsewhere ended, so
 * the windows that load from the API ask again.
 */
export function useActivityFeed(
  live: boolean,
  book: RefObject<FeedBook>,
  isOwnBusy: boolean,
  dispatch: Dispatch<DeskAction>,
  onTurnEnded: () => void,
): void {
  // Read when the next wait is chosen. Kept out of the effect's inputs: a turn starting must not restart the reading.
  const ownBusy = useRef(isOwnBusy);
  useEffect(() => {
    ownBusy.current = isOwnBusy;
  });

  useEffect(() => {
    if (!live) return;
    const controller = new AbortController();
    let timer: number | null = null;
    let isAsking = false;
    let isOver = false;
    let failures = 0;
    let needsCatchUp = true;

    const fetchPage = async (after: number): Promise<ActivityPage> => {
      const { page, dropped } = readActivityPage(await getActivity(after, ACTIVITY_PAGE_SIZE, controller.signal));
      if (dropped > 0) console.warn(`${dropped} events of the agent's activity could not be read and were left out`);
      return page;
    };

    const apply = (step: Step) => {
      book.current = step.book;
      step.actions.forEach(dispatch);
      if (step.actions.some((action) => action.kind === "feedEnd")) onTurnEnded();
    };

    const readNew = async () => {
      // Pages that come back full mean more is waiting (the page was hidden a while): they are read straight away.
      for (let pages = 0; pages < MAX_CATCH_UP_PAGES; pages += 1) {
        const page = await fetchPage(book.current.cursor);
        if (isOver) return;
        if (isRestart(book.current, page)) {
          apply(afterRestart(book.current));
          needsCatchUp = true;
          return;
        }
        apply(takePage(book.current, page, Date.now()));
        if (page.events.length < ACTIVITY_PAGE_SIZE) return;
      }
    };

    const read = async () => {
      if (needsCatchUp) {
        const page = await readFromStart(fetchPage);
        if (isOver) return;
        apply(catchUp(book.current, page, Date.now()));
        needsCatchUp = false;
      } else {
        await readNew();
        if (isOver) return;
      }
      apply(endQuietTurns(book.current, Date.now()));
    };

    const later = () => {
      if (isOver || timer !== null || document.visibilityState !== "visible") return;
      timer = window.setTimeout(tick, pollDelay(book.current, ownBusy.current, failures));
    };

    function tick() {
      timer = null;
      if (isOver || isAsking || document.visibilityState !== "visible") return;
      isAsking = true;
      read()
        .then(() => {
          failures = 0;
        })
        .catch((cause: unknown) => {
          if (isOver) return;
          if (cause instanceof ApiError && cause.status === 404) {
            isOver = true;
            console.debug("This API has no activity feed; the desktop shows only the turns sent from it", cause);
            return;
          }
          failures += 1;
          console.error("Reading the agent's activity failed", cause);
        })
        .finally(() => {
          isAsking = false;
          later();
        });
    }

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        if (timer === null) tick();
        return;
      }
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
    };

    document.addEventListener("visibilitychange", onVisibility);
    tick();
    return () => {
      isOver = true;
      controller.abort();
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [live, book, dispatch, onTurnEnded]);
}
