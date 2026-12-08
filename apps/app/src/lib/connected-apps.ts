"use client";

import { useEffect, useState } from "react";
import { apiGet } from "./api";

interface ConnectionsAnswer {
  connections?: Record<string, { connected?: boolean; scopes?: string; sign_in_expired?: boolean } | undefined>;
}

/** Display names, keyed by the name each logo is filed under in /public/apps. */
export const APP_NAMES: Record<string, string> = {
  gmail: "Gmail",
  calendar: "Google Calendar",
  drive: "Google Drive",
  notion: "Notion",
  github: "GitHub",
  linkedin: "LinkedIn",
  telegram: "Telegram",
};

// Google's permissions are one connection with several parts, so each part is read from the scopes it was granted.
function connectedApps(answer: ConnectionsAnswer): string[] {
  const c = answer.connections ?? {};
  // A Google sign-in Google no longer renews reaches nothing, so its parts are not counted as in reach.
  const google = c.google?.connected && !c.google.sign_in_expired ? String(c.google.scopes ?? "") : "";
  const apps: string[] = [];
  if (google.includes("gmail")) apps.push("gmail");
  if (google.includes("calendar")) apps.push("calendar");
  if (google.includes("drive.file")) apps.push("drive");
  for (const name of ["notion", "github", "linkedin", "telegram"]) if (c[name]?.connected && !c[name]?.sign_in_expired) apps.push(name);
  return apps;
}

/**
 * The apps the persona can reach, by logo name, or null until the answer is in. The read goes through the shared
 * GET cache, so the Today panel and the chat box cost one request between them.
 */
export function useConnectedApps(userId: string | null | undefined): string[] | null {
  const [apps, setApps] = useState<string[] | null>(null);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    apiGet<ConnectionsAnswer>("/api/connections/")
      .then((answer) => {
        if (!cancelled) setApps(connectedApps(answer));
      })
      .catch((err: unknown) => {
        console.warn("the app connections did not load", err);
        if (!cancelled) setApps([]);
      });
    return () => {
      cancelled = true;
    };
  }, [userId]);

  return apps;
}

export function reachLine(count: number): string {
  if (count === 0) return "No apps yet";
  return count === 1 ? "1 app in reach" : `${count} apps in reach`;
}
