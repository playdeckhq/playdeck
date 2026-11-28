"use client";

import { useState } from "react";
import { useDashboard } from "@/contexts/DashboardContext";
import { FindPeople } from "@/components/network/FindPeople";
import { NetworkView } from "@/components/network/NetworkView";

type Tab = "network" | "find";

const TABS: { value: Tab; label: string }[] = [
  { value: "network", label: "Your network" },
  { value: "find", label: "Find people" },
];

function Tabs({ tab, onChange }: { tab: Tab; onChange: (tab: Tab) => void }) {
  return (
    <div className="pd-seg net-tabs" role="group" aria-label="Your network or new people">
      {TABS.map((item) => (
        <button
          key={item.value}
          type="button"
          className={tab === item.value ? "is-on" : undefined}
          aria-pressed={tab === item.value}
          onClick={() => onChange(item.value)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

export default function NetworkPage() {
  const { user } = useDashboard();
  const [tab, setTab] = useState<Tab>("network");
  const tabs = <Tabs tab={tab} onChange={setTab} />;

  if (tab === "find") return <FindPeople lead={tabs} />;
  return <NetworkView userId={user?.id} lead={tabs} onFindPeople={() => setTab("find")} />;
}
