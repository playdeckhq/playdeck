"use client";

import { usePathname } from "next/navigation";
import { History, MessageSquarePlus } from "lucide-react";
import { useChat } from "@/contexts/ChatContext";
import {
  useDashboardActivity,
  type DashboardActivityCounts,
} from "@/contexts/DashboardActivityContext";
import ThemeToggle from "@/components/ThemeToggle";

interface PageHead {
  title: string;
  /** One quiet line beside the title: what the page holds, or what is waiting on it. */
  note: string;
}

const TODAY = new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long" });

/** "1 thing", "3 things". */
function countOf(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

// Matched by prefix, in this order, so a page's sub-routes carry its head too.
const HEADS: [string, (counts: DashboardActivityCounts) => PageHead][] = [
  ["/dashboard/chat", () => ({ title: "Today", note: TODAY.format(new Date()) })],
  [
    "/dashboard/inbox",
    (counts) => ({
      title: "Needs you",
      note:
        counts.inboxAction > 0
          ? `${countOf(counts.inboxAction, "thing is", "things are")} waiting for your answer`
          : "Nothing is waiting for you",
    }),
  ],
  ["/dashboard/messages", () => ({ title: "Conversations", note: "Between your persona and the people it talks to" })],
  [
    "/dashboard/meetings",
    (counts) => ({
      title: "Calendar",
      note:
        counts.meetingsAction > 0
          ? `${countOf(counts.meetingsAction, "meeting needs", "meetings need")} your answer`
          : "Meetings your persona is arranging",
    }),
  ],
  ["/dashboard/people", () => ({ title: "Network", note: "People your persona can reach for you" })],
  ["/dashboard/groups", () => ({ title: "Teams", note: "Shared spaces with other people's personas" })],
  ["/dashboard/brief", () => ({ title: "Playbook", note: "How your persona acts for you, and what it may never do alone" })],
  ["/dashboard/vault", () => ({ title: "Vault", note: "The apps your persona can use, and who stands behind it" })],
  ["/dashboard/receipts", () => ({ title: "Receipts", note: "Every permission and every decision, anchored on Concordium" })],
  ["/dashboard/settings", () => ({ title: "Settings", note: "" })],
];

// A team's own page: /dashboard/groups/<id>. Its header carries the title and controls itself.
const TEAM_PAGE = /^\/dashboard\/groups\/[^/]+/;

export default function AppTopBar() {
  const pathname = usePathname();
  const { newChat, toggleHistory } = useChat();
  const { counts } = useDashboardActivity();

  if (TEAM_PAGE.test(pathname)) return null;

  const match = HEADS.find(([route]) => pathname === route || pathname.startsWith(`${route}/`));
  const head: PageHead = match ? match[1](counts) : { title: "Playdeck", note: "" };

  const isChatPage = pathname === "/dashboard/chat" || pathname.startsWith("/dashboard/chat/");

  return (
    <div className="topbar-v2">
      <h3>{head.title}</h3>
      {head.note && <span className="topbar-note">{head.note}</span>}
      <div className="topbar-actions">
        {isChatPage && (
          <>
            <button
              type="button"
              className="icon-btn"
              onClick={toggleHistory}
              aria-label="Chat history"
              title="Chat history"
            >
              <History size={15} />
            </button>
            <button type="button" className="new-chat-btn" onClick={newChat}>
              <MessageSquarePlus size={15} />
              New chat
            </button>
          </>
        )}
        <ThemeToggle />
      </div>
    </div>
  );
}
