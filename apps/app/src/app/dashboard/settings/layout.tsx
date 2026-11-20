"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const TABS = [
  { href: "/dashboard/settings/you",      label: "You" },
  { href: "/dashboard/settings/identity", label: "Verified owner" },
  { href: "/dashboard/settings/memory",   label: "Memory" },
  { href: "/dashboard/settings/pages",    label: "Published pages" },
  { href: "/dashboard/settings/apps",     label: "Other AI apps" },
];

export default function SettingsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  return (
    <>
      <nav className="tabs" aria-label="Settings sections">
        {TABS.map((t) => {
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
