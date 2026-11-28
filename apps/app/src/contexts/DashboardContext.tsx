"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useRouter } from "next/navigation";
import { getSupabase } from "@/lib/supabase";
import { clientOrigin } from "@/lib/origin";
import { type User } from "@supabase/supabase-js";
import {
  computeOnboardingStep,
  readOnboardingMeta,
  type OnboardingStep,
} from "@/lib/onboarding";
import { completePlaydeckOAuth } from "@/lib/playdeck-oauth";
import { captureSignupMeta } from "@/lib/signup-meta";
import { authFetch } from "@/lib/api";
import { getConcordiumState, messageOf } from "@/lib/concordium";

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

/**
 * Pick the user object to store on an auth event. Keep the previous
 * reference on a pure token refresh (same id + unchanged user_metadata) so
 * downstream effects don't re-run on every tab refocus. But ACCEPT the new
 * object when user_metadata changed — otherwise onboarding flags written via
 * updateUser (brief_created, skipped_brief, …) never propagate to the
 * live context, which strands the onboarding flow on a step it already
 * completed.
 */
function mergeUser(prev: User | null, next: User): User {
  if (prev?.id !== next.id) return next;
  const a = JSON.stringify(prev.user_metadata ?? {});
  const b = JSON.stringify(next.user_metadata ?? {});
  return a === b ? prev : next;
}

interface DashboardContextValue {
  user: User | null;
  loading: boolean;
  hasPersona: boolean;
  personaLoading: boolean;
  onboardingStep: OnboardingStep | null;
  onboardingLoading: boolean;
  /** Cached "this user finished onboarding" hint (localStorage). Lets the shell
   *  render immediately for returning users instead of waiting on the persona/
   *  calendar fetches. */
  knownOnboarded: boolean;
  /** Whether the owner's Concordium account stands behind this persona. Null until that is known. */
  ownerVerified: boolean | null;
  refreshPersona: () => Promise<void>;
  /** Works the step out again and hands it back, so a screen can send the person on to the right one. */
  refreshOnboarding: () => Promise<OnboardingStep | null>;
  /** Reads the persona's standing on Concordium again. Called after the owner signs a step. */
  refreshOwnerVerified: () => Promise<void>;
  handleLogout: () => Promise<void>;
}

const DashboardContext = createContext<DashboardContextValue>({
  user: null,
  loading: true,
  hasPersona: false,
  personaLoading: true,
  onboardingStep: null,
  onboardingLoading: true,
  knownOnboarded: false,
  ownerVerified: null,
  refreshPersona: async () => {},
  refreshOnboarding: async () => null,
  refreshOwnerVerified: async () => {},
  handleLogout: async () => {},
});

/** localStorage key for the cached onboarding-done flag, per user. */
const onboardedKey = (userId: string) => `playdeck:onboarded:${userId}`;

export function useDashboard() {
  return useContext(DashboardContext);
}


/**
 * Whether the person has a replica, or null when the API could not say. A failed request used to count as "no
 * replica", which sent people who had finished onboarding back into it (and off the page they were on) whenever
 * one request failed. So a failure is asked again twice, and then reported as unknown.
 */
async function fetchHasPersona(userId: string): Promise<boolean | null> {
  for (const wait of [0, 600, 1800]) {
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    try {
      const res = await authFetch(`${API_BASE}/api/persona/${userId}/status`);
      // 4xx is an answer about this person; only a server failure is worth asking again.
      if (res.ok) return (await res.json()).deployed === true;
      if (res.status < 500) return false;
    } catch (cause) {
      console.warn("[dashboard] replica status did not arrive", cause);
    }
  }
  return null;
}

/** What this browser last knew: whether this person had finished onboarding. */
function readOnboardedCache(userId: string): boolean {
  try {
    return window.localStorage.getItem(onboardedKey(userId)) === "1";
  } catch {
    return false;
  }
}

/**
 * Whether the persona is registered on Concordium with its card pinned. Never rejects: a user
 * with no persona yet is simply not verified, and when the API cannot be reached the answer is
 * unknown (null), so the shell shows neither state.
 */
async function readOwnerVerified(userId: string): Promise<boolean | null> {
  try {
    const state = await getConcordiumState(userId);
    return state.status === "pinned";
  } catch (cause) {
    // The API answers "Create your persona first." until onboarding has made one.
    return messageOf(cause).includes("persona first") ? false : null;
  }
}

export function DashboardProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  const [hasPersona, setHasPersona] = useState(false);
  const [personaLoading, setPersonaLoading] = useState(true);

  const [onboardingStep, setOnboardingStep] = useState<OnboardingStep | null>(null);
  const [onboardingLoading, setOnboardingLoading] = useState(true);

  const [ownerVerified, setOwnerVerified] = useState<boolean | null>(null);

  const recomputeOnboarding = useCallback(
    async (currentUser: User) => {
      setOnboardingLoading(true);
      const sb = getSupabase();
      const { data: { session } } = await sb.auth.getSession();
      const jwt = session?.access_token;

      // Unknown keeps what this browser last knew, so a failed request never moves anyone.
      const persona = (await fetchHasPersona(currentUser.id)) ?? readOnboardedCache(currentUser.id);

      setHasPersona(persona);
      setPersonaLoading(false);

      const step = computeOnboardingStep({
        meta: readOnboardingMeta(currentUser),
        hasPersona: persona,
      });
      setOnboardingStep(step);
      setOnboardingLoading(false);

      // Cache the terminal state so the NEXT load can skip the boot gate. The
      // `knownOnboarded` value below is derived from this cache (re-read when
      // onboardingStep changes), so no extra state update is needed here.
      try {
        if (step === "done") window.localStorage.setItem(onboardedKey(currentUser.id), "1");
        else window.localStorage.removeItem(onboardedKey(currentUser.id));
      } catch {
        /* localStorage unavailable */
      }

      if (step === "done") {
        // Front-door: if the user arrived via Playdeck's OAuth, finish the hand-off now
        // (redirects back to the originating client) instead of dropping into the app.
        await completePlaydeckOAuth(jwt);
      }
      return step;
    },
    [],
  );

  const refreshPersona = useCallback(async () => {
    if (!user) return;
    setPersonaLoading(true);
    await recomputeOnboarding(user);
  }, [user, recomputeOnboarding]);

  const refreshOnboarding = useCallback(async () => {
    if (!user) return null;
    // Pull the freshest user so user_metadata.onboarding is current.
    const sb = getSupabase();
    const { data: { user: freshUser } } = await sb.auth.getUser();
    if (!freshUser) return null;
    setUser(freshUser);
    return recomputeOnboarding(freshUser);
  }, [user, recomputeOnboarding]);

  useEffect(() => {
    const sb = getSupabase();
    const {
      data: { subscription },
    } = sb.auth.onAuthStateChange((_event, session) => {
      if (!session) {
        router.replace("/");
      } else {
        // Keep the prev object on a pure token refresh, but adopt the new
        // one when user_metadata changed (see mergeUser) so onboarding
        // flags propagate instead of getting silently dropped.
        setUser((prev) => mergeUser(prev, session.user));
        setLoading(false);
      }
    });

    sb.auth.getSession().then(({ data: { session } }) => {
      if (!session) {
        router.replace("/");
      } else {
        setUser((prev) => mergeUser(prev, session.user));
        setLoading(false);
      }
    });

    return () => subscription.unsubscribe();
  }, [router]);

  useEffect(() => {
    if (user) {
      void recomputeOnboarding(user);
      // Silent one-time signup metadata capture (IP/geo/browser/OS/device).
      // Fire-and-forget; guarded by localStorage + user_metadata.signup_meta.
      void captureSignupMeta(user);
    }
  }, [user, recomputeOnboarding]);

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    void readOwnerVerified(user.id).then((verified) => {
      if (!cancelled) setOwnerVerified(verified);
    });
    return () => {
      cancelled = true;
    };
  }, [user]);

  const refreshOwnerVerified = useCallback(async () => {
    if (!user) return;
    setOwnerVerified(await readOwnerVerified(user.id));
  }, [user]);

  // Derived from the localStorage cache (written by recomputeOnboarding) rather
  // than held as state: true the moment a returning user resolves, so the shell
  // renders without waiting on the persona/calendar fetches. The un-onboarded
  // edge is handled by the redirect effect above, so re-reading on every step
  // change isn't needed — keying on `user` is enough.
  const knownOnboarded = useMemo(() => {
    if (!user) return false;
    try {
      return window.localStorage.getItem(onboardedKey(user.id)) === "1";
    } catch {
      return false;
    }
  }, [user]);

  const handleLogout = async () => {
    try {
      const { error } = await getSupabase().auth.signOut();
      if (error) console.error("Sign out failed:", error.message);
    } catch (err) {
      console.error("Sign out failed:", err);
    }
    window.location.assign(`${clientOrigin()}/`);
  };

  return (
    <DashboardContext.Provider
      value={{
        user,
        loading,
        hasPersona,
        personaLoading,
        onboardingStep,
        onboardingLoading,
        knownOnboarded,
        ownerVerified,
        refreshPersona,
        refreshOnboarding,
        refreshOwnerVerified,
        handleLogout,
      }}
    >
      {children}
    </DashboardContext.Provider>
  );
}
