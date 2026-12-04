"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { CHAIN_UI } from "@/lib/chainUi";

// Other AI apps connect to an address that is set when the app is built (settings/apps/page.tsx reads the same two
// settings). With neither set the page has nothing to set up, so its tab is left out. The pattern drops trailing
// slashes, as the page does, so a bare "/" counts as not set.
const MEMORY_API = (process.env.NEXT_PUBLIC_MEMORY_API_URL || "").replace(/\/+$/, "");
const OTHER_APPS_ON = (process.env.NEXT_PUBLIC_MCP_URL || MEMORY_API).replace(/\/+$/, "") !== "";

const TABS: readonly { href: string; label: string; chainOnly?: boolean; off?: boolean }[] = [
  { href: "/dashboard/settings/you",      label: "You" },
  { href: "/dashboard/settings/identity", label: "Verified owner", chainOnly: true },
  { href: "/dashboard/settings/agent-id", label: "Agent ID", chainOnly: true },
  { href: "/dashboard/settings/memory",   label: "Memory" },
  { href: "/dashboard/settings/sharing",  label: "Ask my replica" },
  { href: "/dashboard/settings/agents",   label: "Other agents" },
  { href: "/dashboard/settings/gates",    label: "Gates", chainOnly: true },
  { href: "/dashboard/settings/outside-tools", label: "Outside tools" },
  { href: "/dashboard/settings/briefs",   label: "Briefs" },
  { href: "/dashboard/settings/data",     label: "Your data" },
  { href: "/dashboard/settings/pages",    label: "Published pages" },
  { href: "/dashboard/settings/apps",     label: "Other AI apps", off: !OTHER_APPS_ON },
];

// The chain tabs: the owner steps and gates that check callers on Concordium, and the Agent ID bind on BNB Chain.
const SHOWN_TABS = TABS.filter((t) => !t.off && (CHAIN_UI || !t.chainOnly));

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
