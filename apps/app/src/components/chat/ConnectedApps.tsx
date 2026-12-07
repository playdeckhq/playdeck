"use client";

import { useEffect, useState } from "react";
import { Check } from "@/components/ui/icons";

import { apiGet } from "@/lib/api";
import { WaitLine } from "@/components/ui/DotGrid";

interface ConnectionsAnswer {
  connections?: Record<string, { connected?: boolean } | undefined>;
}

// How each app the server knows is named to the person.
const APP_NAMES: Record<string, string> = {
  google: "Google Calendar and Gmail",
  notion: "Notion",
  github: "GitHub",
  linkedin: "LinkedIn",
  telegram: "Telegram",
  twitter: "X",
};

/** The apps this persona can really use right now, read from the server each time the list is opened. */
export default function ConnectedApps() {
  const [apps, setApps] = useState<string[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    apiGet<ConnectionsAnswer>("/api/connections/")
      .then((answer) => {
        const connected = Object.entries(answer.connections ?? {})
          .filter(([, state]) => state?.connected === true)
          .map(([key]) => APP_NAMES[key] ?? key);
        setApps(connected);
      })
      .catch((err: unknown) => {
        console.error("Loading the connected apps failed", err);
        setFailed(true);
      });
  }, []);

  if (failed) return <p className="tool-popover-note">The list did not load. Open the Vault to see your apps.</p>;
  if (apps === null) return <WaitLine className="tool-popover-note" label="Loading" />;
  if (apps.length === 0) {
    return (
      <p className="tool-popover-note">
        No app is connected yet. Until one is, your agent works from your playbook and what you tell it.
      </p>
    );
  }
  return (
    <>
      {apps.map((name) => (
        <div key={name} className="tool-popover-row" role="menuitem">
          <span className="tool-popover-icon tone-ink">
            <Check />
          </span>
          <span className="tool-popover-text">
            <span className="t-label">{name}</span>
          </span>
        </div>
      ))}
    </>
  );
}
