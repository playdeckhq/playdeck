"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { useDashboard } from "@/contexts/DashboardContext";
import { takeReturn } from "@/lib/market";

/**
 * The /dashboard root is just a redirect. If the user hasn't finished
 * onboarding, DashboardShell will intercept the next route and bounce
 * them to /onboarding/<step> before anything renders.
 *
 * One special case: when the OAuth providers redirect back here with a
 * ?oauth=... flag, our cached onboarding state is stale — the token was
 * only just written. Refresh the context before handing off, otherwise
 * the guard can send the user back to the same step they just completed.
 */
export default function DashboardRedirect() {
  const router = useRouter();
  const { refreshOnboarding } = useDashboard();
  const backTo = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    const run = async () => {
      const params = new URLSearchParams(window.location.search);
      if (params.get("oauth")) {
        await refreshOnboarding();
      }
      // A visitor sent to sign in from the market goes back to the listing they were on (lib/market.ts). The stored
      // page is read once and held in a ref, since the effect can run twice and the second read would find nothing.
      if (backTo.current === undefined) backTo.current = takeReturn();
      router.replace(backTo.current ?? "/dashboard/chat");
    };
    void run();
  }, [router, refreshOnboarding]);

  return null;
}
