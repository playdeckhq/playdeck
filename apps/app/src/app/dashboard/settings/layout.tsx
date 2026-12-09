"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { CHAIN_UI } from "@/lib/chainUi";

// "Other AI apps" (settings/apps) left the tabs on 9 Dec with Teams, Network and Bring your agent; its page still
// answers for links people saved.
const TABS: readonly { href: string; label: string; chainOnly?: boolean }[] = [
  { href: "/dashboard/settings/you",      label: "You" },
  { href: "/dashboard/settings/identity", label: "Verified owner", chainOnly: true },
  { href: "/dashboard/settings/agent-id", label: "Agent ID", chainOnly: true },
  { href: "/dashboard/settings/memory",   label: "Memory" },
  { href: "/dashboard/settings/sharing",  label: "Ask my agent" },
  { href: "/dashboard/settings/agents",   label: "Other agents" },
  { href: "/dashboard/settings/gates",    label: "Gates", chainOnly: true },
  { href: "/dashboard/settings/outside-tools", label: "Outside tools" },
  { href: "/dashboard/settings/briefs",   label: "Briefs" },
  { href: "/dashboard/settings/data",     label: "Your data" },
  { href: "/dashboard/settings/pages",    label: "Published pages" },
];

// The chain tabs: the owner steps and gates that check callers on Concordium, and the Agent ID bind on BNB Chain.
const SHOWN_TABS = TABS.filter((t) => CHAIN_UI || !t.chainOnly);

export default function SettingsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  return (
    <>
      <nav className="tabs" aria-label="Settings sections">
        {SHOWN_TABS.map((t) => {
          const active = pathname === t.href || pathname.startsWith(t.href + "/");
          return (
            <Link
              key={t.href}
              href={t.href}
              className={`tab ${active ? "active" : ""}`}
            >
              {t.label}
            </Link>
          );
        })}
      </nav>
      <div className="settings-body">{children}</div>
    </>
  );
}
