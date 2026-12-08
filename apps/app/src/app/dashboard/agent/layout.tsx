"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { CHAIN_UI } from "@/lib/chainUi";

const ROOT = "/dashboard/agent";

// One line per part of the agent. A part is listed only once it works: a tab never stands for something to come.
const TABS: readonly { href: string; label: string }[] = [
  { href: ROOT, label: "Your agent" },
  { href: `${ROOT}/desktop`, label: "Desktop" },
  { href: `${ROOT}/computer`, label: "Computer" },
  { href: `${ROOT}/mail`, label: "Mail" },
  { href: `${ROOT}/schedules`, label: "Schedules" },
  { href: `${ROOT}/workflows`, label: "Workflows" },
  { href: `${ROOT}/browser`, label: "Browser" },
  { href: `${ROOT}/channels`, label: "Channels" },
];

/** The root tab is a prefix of every other one, so it is the current tab only on its own address. */
function isCurrent(pathname: string, href: string): boolean {
  if (href === ROOT) return pathname === ROOT;
  return pathname === href || pathname.startsWith(`${href}/`);
}

export default function AgentLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  return (
    <>
      {/* While the chain screens are off each page says so on its own, and there is nothing to switch between. */}
      {CHAIN_UI && (
        <nav className="tabs" aria-label="Your agent">
          {TABS.map((tab) => {
            const current = isCurrent(pathname, tab.href);
            return (
              <Link
                key={tab.href}
                href={tab.href}
                className={current ? "tab active" : "tab"}
                aria-current={current ? "page" : undefined}
              >
                {tab.label}
              </Link>
            );
          })}
        </nav>
      )}
      <div className="settings-body">{children}</div>
    </>
  );
}
