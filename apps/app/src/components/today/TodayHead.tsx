"use client";

import Link from "next/link";
import { Bell, Blocks, CalendarDays, CreditCard, MessageCircle, ReceiptText, Sparkles, type IconComponent } from "@/components/ui/icons";
import { useDashboard } from "@/contexts/DashboardContext";
import { useDashboardActivity } from "@/contexts/DashboardActivityContext";
import { CHAIN_UI } from "@/lib/chainUi";
import { useConnectedApps } from "@/lib/connected-apps";
import { useToday } from "./TodayContext";

interface Stat {
  label: string;
  /** Null while the number is being read, or when it could not be read: a dash is shown, never a made-up zero. */
  value: number | null;
  /** What the number counts, for the tile's tooltip. */
  hint: string;
  href: string;
  icon: IconComponent;
}

/** What the agent does for its owner, said in one line so the chat keeps the height. */
export function TodayHero() {
  return (
    <p className="today-hero">
      <Sparkles size={16} aria-hidden="true" />
      Your agent is working. Only the important things come to you.
    </p>
  );
}

/** The day in five numbers, each read from the API and each a way into the page that holds the detail. */
export function TodayStats() {
  const { user } = useDashboard();
  const { counts, loading } = useDashboardActivity();
  const apps = useConnectedApps(user?.id);
  const day = useToday();

  // With the calendar connected the tile counts today's events; without it, the meetings the agent is arranging.
  const onCalendar = day?.events ?? null;
  const fifth: Stat = CHAIN_UI
    ? {
        label: "Spend requests",
        value: day?.spending ? day.spending.spends.filter((spend) => spend.status === "pending").length : null,
        hint: "Spends waiting for your approval",
        href: "/dashboard/wallet",
        icon: CreditCard,
      }
    : {
        label: "Apps",
        value: apps ? apps.length : null,
        hint: "Apps your agent can use",
        href: "/dashboard/vault",
        icon: Blocks,
      };
  const stats: Stat[] = [
    {
      label: "Handled",
      value: day ? day.handled : null,
      hint: "Settled under your rules in the last day",
      href: "/dashboard/receipts",
      icon: MessageCircle,
    },
    {
      label: "Meetings",
      value: onCalendar ? onCalendar.length : loading ? null : counts.meetingsTotal,
      hint: onCalendar ? "On your calendar today" : "Meetings your agent is arranging",
      href: "/dashboard/meetings",
      icon: CalendarDays,
    },
    {
      label: "Waiting",
      value: loading ? null : counts.inboxAction,
      hint: "Things waiting for your answer",
      href: "/dashboard/inbox",
      icon: Bell,
    },
    {
      label: "Receipts",
      value: day ? day.recorded : null,
      hint: "Records written in the last day",
      href: "/dashboard/receipts",
      icon: ReceiptText,
    },
    fifth,
  ];

  return (
    <nav className="today-stats" aria-label="Your day in numbers">
      <ul>
        {stats.map(({ label, value, hint, href, icon: Icon }) => (
          <li key={label}>
            <Link className="today-stat" href={href} title={hint}>
              <Icon size={20} aria-hidden="true" />
              <span className="today-stat-words">
                <small>{label}</small>
                <b>{value ?? "–"}</b>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
