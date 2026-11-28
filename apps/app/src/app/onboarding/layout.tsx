"use client";

import { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";
import { DashboardProvider, useDashboard } from "@/contexts/DashboardContext";
import { BootLoader, Monogram, type BootStage } from "@/components/ui";

// The four screens, in order. Only the first must be done here: every later one has its own way past it.
const PHASES = [
  { label: "You", path: "/onboarding/you" },
  { label: "Apps", path: "/onboarding/apps" },
  { label: "Rules", path: "/onboarding/rules" },
  { label: "First task", path: "/onboarding/try" },
] as const;

function Progress({ pathname }: { pathname: string }) {
  const at = PHASES.findIndex((phase) => phase.path === pathname);
  if (at < 0) return <span />;
  return (
    <ol className="ob-progress" aria-label={`Step ${at + 1} of ${PHASES.length}`}>
      {PHASES.map((phase, i) => (
        <li
          key={phase.label}
          className={i < at ? "is-done" : i === at ? "is-on" : undefined}
          aria-current={i === at ? "step" : undefined}
        >
          <i aria-hidden="true" />
          <span>{phase.label}</span>
        </li>
      ))}
    </ol>
  );
}

function OnboardingShell({ children }: { children: React.ReactNode }) {
  const { user, loading, onboardingStep, onboardingLoading, personaLoading } = useDashboard();
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    if (!loading && !user) {
      router.replace("/");
    }
    if (
      !loading &&
      !onboardingLoading &&
      onboardingStep === "done"
    ) {
      router.replace("/dashboard/chat");
    }
  }, [loading, user, onboardingLoading, onboardingStep, router]);

  // Only block on the INITIAL load (no step computed yet). `onboardingLoading`
  // flips true→false on every background refreshOnboarding() call; gating the
  // whole shell on it would unmount the active step mid-flow — wiping its local
  // state (e.g. the brief's "created" view) and re-firing its resume effect in
  // a loop. Once a step is known, keep the step mounted across refreshes.
  const stillBooting =
    loading || !user || onboardingStep === null || onboardingStep === "done";

  if (stillBooting) {
    let stage: BootStage = "signin";
    if (!loading && user) {
      if (personaLoading) stage = "persona";
      else if (onboardingLoading) stage = "accounts";
      else stage = "ready";
    }
    return <BootLoader stage={stage} audience="new" />;
  }

  return (
    <div className="onboarding-shell pd-look">
      <div className="onboarding-topbar">
        <div className="brand">
          <Monogram size="sm" />
          <span className="brand-text">
            play<b>deck</b>
          </span>
        </div>
        <Progress pathname={pathname} />
        <span />
      </div>
      <div className="onboarding-content">{children}</div>
    </div>
  );
}

export default function OnboardingLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <DashboardProvider>
      <OnboardingShell>{children}</OnboardingShell>
    </DashboardProvider>
  );
}
