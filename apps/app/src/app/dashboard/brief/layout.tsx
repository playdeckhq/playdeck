"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

// The playbook has two halves: what the persona is told in the owner's own words, and the rules it cannot talk
// its way around.
const TABS = [
  { href: "/dashboard/brief", label: "In your words" },
  { href: "/dashboard/brief/rules", label: "Rules" },
];

export default function PlaybookLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  return (
    <>
      <nav className="tabs" aria-label="Playbook sections">
        {TABS.map((tab) => (
          <Link
            key={tab.href}
            href={tab.href}
            className={pathname === tab.href ? "tab active" : "tab"}
            aria-current={pathname === tab.href ? "page" : undefined}
          >
            {tab.label}
          </Link>
        ))}
      </nav>
      {children}
    </>
  );
}
