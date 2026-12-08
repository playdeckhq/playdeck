"use client";

import { useState } from "react";
import { DotGrid } from "@/components/ui/DotGrid";

interface PersonFaceProps {
  name: string;
  src?: string | null;
  /** The name is still being looked up: the face is the app's at-work mark. */
  waiting?: boolean;
  size?: "sm" | "md";
}

// Soft tile colours for a person with no picture, picked from the name so a person keeps their colour.
const TONES = ["green", "pink", "violet", "amber", "sky", "teal"] as const;

function toneOf(name: string): (typeof TONES)[number] {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return TONES[hash % TONES.length];
}

export function PersonFace({ name, src, waiting = false, size = "md" }: PersonFaceProps) {
  // The address that failed, so a new picture for the same face is tried again.
  const [brokenSrc, setBrokenSrc] = useState<string | null>(null);
  const tone = toneOf(name || "?");
  const className = `sch-face sch-face-${size} sch-tone-${tone}`;

  if (waiting) {
    return (
      <span className={className} aria-hidden="true">
        <DotGrid />
      </span>
    );
  }
  if (src && src !== brokenSrc) {
    return (
      <span className={className} aria-hidden="true">
        <img src={src} alt="" referrerPolicy="no-referrer" onError={() => setBrokenSrc(src)} />
      </span>
    );
  }
  return (
    <span className={className} aria-hidden="true">
      {(name.trim()[0] ?? "?").toUpperCase()}
    </span>
  );
}
