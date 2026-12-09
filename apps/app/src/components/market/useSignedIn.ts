"use client";

import { useEffect, useState } from "react";

import { getSupabase } from "@/lib/supabase";

/**
 * Who is looking at a public market page: the signed-in person's user id, null for a visitor who is not signed in,
 * and undefined until the session has been read. The market is open to everyone, so nothing here sends anyone away.
 */
export function useSignedIn(): string | null | undefined {
  const [userId, setUserId] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    const supabase = getSupabase();
    let cancelled = false;
    supabase.auth
      .getSession()
      .then(({ data }) => {
        if (!cancelled) setUserId(data.session?.user.id ?? null);
      })
      .catch((error: unknown) => {
        // A session that cannot be read is treated as signed out: the page still shows everything for sale.
        console.warn("market: the session could not be read", error);
        if (!cancelled) setUserId(null);
      });
    const { data } = supabase.auth.onAuthStateChange((_event, session) => setUserId(session?.user.id ?? null));
    return () => {
      cancelled = true;
      data.subscription.unsubscribe();
    };
  }, []);

  return userId;
}
