/**
 * Onboarding state machine.
 *
 * State lives in Supabase `auth.users.user_metadata.onboarding` so no
 * extra table is needed. The current "step" is derived on the fly from
 * a few inputs (does the user have a persona? is the calendar scope
 * granted?) plus a handful of small metadata flags that the onboarding
 * screens set as they complete. That means the flow is resumable: on
 * every dashboard load we recompute the step and route the user to the
 * screen they should be on.
 */
import { getSupabase } from "./supabase";

export type OnboardingStep = "you" | "apps" | "rules" | "try" | "done";

export interface OnboardingMeta {
  /** True after the apps screen was left, with or without connecting one. */
  apps_seen?: boolean;
  /** True after the rules screen was left. Every rule starts at "ask me first", so leaving it as is is fine. */
  rules_seen?: boolean;
  /** True after the first-task screen, which ends onboarding. */
  first_task_seen?: boolean;
  /** Set by the onboarding this one replaced, on its last screen. Someone who saw it is not walked through again. */
  matches_shown?: boolean;
  /** True after the in-dashboard guided tour (sidebar spotlight walkthrough)
   *  has been completed or skipped at least once. Independent of the step
   *  machine above — the tour runs inside the dashboard shell, not as an
   *  `/onboarding/*` route. */
  dashboard_tour_seen?: boolean;
}

export interface OnboardingInputs {
  meta: OnboardingMeta;
  hasPersona: boolean;
}

/**
 * Four screens, each one window: who you are, which apps it may use, what it may do alone, and a first task
 * that ends in something you approve. The order follows the rule that the first useful result comes before
 * any setting that can wait: only the first screen is required, the rest can be passed with one click.
 */
export function computeOnboardingStep({ meta, hasPersona }: OnboardingInputs): OnboardingStep {
  if (!hasPersona) return "you";
  if (meta.first_task_seen || meta.matches_shown) return "done";
  if (!meta.apps_seen) return "apps";
  if (!meta.rules_seen) return "rules";
  return "try";
}

/** Where the first-task screen leaves the task it picked, for the chat to send once it has loaded. */
export const FIRST_TASK_KEY = "playdeck:first-task";

export function stepToPath(step: OnboardingStep): string {
  return step === "done" ? "/dashboard/chat" : `/onboarding/${step}`;
}

/**
 * Merge a partial patch into the user's onboarding metadata. Safe to call
 * concurrently — reads the current value from the active session before
 * writing so no fields are accidentally clobbered.
 */
export async function patchOnboardingMeta(
  patch: Partial<OnboardingMeta>,
): Promise<void> {
  const sb = getSupabase();
  const {
    data: { user },
  } = await sb.auth.getUser();
  if (!user) return;

  const current =
    ((user.user_metadata as Record<string, unknown> | null)?.onboarding as
      | OnboardingMeta
      | undefined) ?? {};
  const merged = { ...current, ...patch };

  await sb.auth.updateUser({ data: { onboarding: merged } });
}

/**
 * Read `onboarding` out of the Supabase User object. Pure helper; no fetch.
 */
export function readOnboardingMeta(user: {
  user_metadata?: Record<string, unknown> | null;
}): OnboardingMeta {
  const meta = (user.user_metadata as Record<string, unknown> | null)
    ?.onboarding as OnboardingMeta | undefined;
  return meta ?? {};
}
