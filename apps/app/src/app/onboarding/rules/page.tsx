"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import RulesPanel from "@/components/RulesPanel";
import { useDashboard } from "@/contexts/DashboardContext";
import { patchOnboardingMeta, stepToPath } from "@/lib/onboarding";

export default function RulesStep() {
  const router = useRouter();
  const { refreshOnboarding } = useDashboard();
  const [working, setWorking] = useState(false);

  const next = async () => {
    setWorking(true);
    await patchOnboardingMeta({ rules_seen: true });
    router.replace(stepToPath((await refreshOnboarding()) ?? "try"));
  };

  return (
    <section className="ob-stage ob-stage--rules">
      <div className="ob-words">
        <h1>
          <span className="ob-serif">What may it do alone?</span>
          <span>Everything starts at “ask me first”.</span>
        </h1>
        <p className="ob-lede">
          For when someone else’s assistant asks it to act. Each change saves at once and goes on your record.
        </p>
      </div>

      <div className="ob-rules">
        <RulesPanel compact />
      </div>

      <div className="ob-actions ob-actions--center">
        <button type="button" className="ob-btn" onClick={() => void next()} disabled={working}>
          {working ? "One sec…" : "Continue"}
        </button>
      </div>
    </section>
  );
}
