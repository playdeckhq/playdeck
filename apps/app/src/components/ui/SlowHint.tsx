"use client";

import { useEffect, useState } from "react";

// The hosted backend sleeps after a quiet spell and needs a few seconds to wake. Past this point a loader
// that says nothing looks stuck, so it says why it is still there.
const SLOW_AFTER_MS = 4000;

export function SlowHint({ className = "" }: { className?: string }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), SLOW_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, []);
  if (!slow) return null;
  return (
    <p className={`slow-hint ${className}`.trim()} role="status">
      Waking your persona. After a quiet spell this takes a few seconds.
    </p>
  );
}
