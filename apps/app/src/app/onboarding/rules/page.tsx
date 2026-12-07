"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ReceiptText, ShieldCheck, SlidersHorizontal } from "@/components/ui/icons";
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
        <h1>Decide what it may do on its own.</h1>
        <p className="ob-lede">For when someone else’s agent asks it to act for you. Everything starts at “Ask me first”.</p>
      </div>

      <div className="ob-split">
        <div className="ob-card ob-rules">
          <RulesPanel compact />
        </div>

        <div className="ob-aside">
          <h2>How rules work</h2>
          <ul>
            <li>
              <ShieldCheck size={16} aria-hidden="true" />
              <span>They are checked outside the model, so nothing written in a mail or a message can change them.</span>
            </li>
            <li>
              <ReceiptText size={16} aria-hidden="true" />
              <span>Each change saves at once and goes on your receipts.</span>
            </li>
            <li>
              <SlidersHorizontal size={16} aria-hidden="true" />
              <span>You can change them any time in Playbook, Rules.</span>
            </li>
          </ul>
          <div className="ob-aside-foot">
            <button type="button" className="ob-btn" onClick={() => void next()} disabled={working}>
              {working ? "One sec…" : "Continue"}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
