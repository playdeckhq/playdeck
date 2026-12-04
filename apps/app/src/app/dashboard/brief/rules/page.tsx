"use client";

import Link from "next/link";
import { Lock } from "lucide-react";

import RulesPanel from "@/components/RulesPanel";
import { CHAIN_UI } from "@/lib/chainUi";

export default function PlaybookRulesPage() {
  return (
    <>
      {/* A rule says who decides. Whether the act is open at all follows the owner's proof, which the API asks first
          (the level is services/api/agent/power.py's to decide): a verified owner for the computer
          (mcp/tools/computer.py), and the fact "adult" for mail from the agent's own address, the remote browser and
          paying (mcp/tools/mail.py, mcp/tools/browser.py, agent/concordium/payments.py). Both are done on the Verified
          owner page, which is there only with the chain screens on. */}
      {CHAIN_UI && (
        <p className="proof-note">
          <Lock size={12} aria-hidden="true" />
          Some acts also need proof. Your agent runs a command only for a verified owner. It sends mail from its own
          address, uses the remote browser and pays another agent only once you have proved you are an adult. You do
          both in <Link href="/dashboard/settings/identity">Settings, Verified owner</Link>.
        </p>
      )}
      <RulesPanel />
    </>
  );
}
