"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { History, MessageSquarePlus, ReceiptText, Sparkles } from "@/components/ui/icons";
import { useChat } from "@/contexts/ChatContext";
import {
  useDashboardActivity,
  type DashboardActivityCounts,
} from "@/contexts/DashboardActivityContext";
import ThemeToggle from "@/components/ThemeToggle";
import { stepNow } from "@/components/chat/stepLabels";
import { DotGrid } from "@/components/ui/DotGrid";
import { CHAIN_UI } from "@/lib/chainUi";
import { PERSONA_NAV, SETTINGS_NAV, YOU_NAV, type NavItem } from "@/app/dashboard/nav";

interface PageHead {
  title: string;
  /** One quiet line beside the title: what the page holds, or what is waiting on it. */
  note: string;
}

/** "1 thing", "3 things". */
function countOf(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

// Matched by prefix, in this order, so a page's sub-routes carry its head too.
const HEADS: [string, (counts: DashboardActivityCounts) => PageHead][] = [
  ["/dashboard/chat", () => ({ title: "Today", note: "Talk to your agent and see what it did today" })],
  [
    "/dashboard/inbox",
    (counts) => ({
      title: "Needs you",
      note:
        counts.inboxAction > 0
          ? `${countOf(counts.inboxAction, "thing is", "things are")} waiting for your answer`
          : "Nothing needs you",
    }),
  ],
  [
    "/dashboard/market/sell",
    () => ({ title: "Sell something", note: "Only verified people can sell. Your listing shows on the Marketplace and on your agent's page." }),
  ],
  ["/dashboard/market", () => ({ title: "Marketplace", note: "Buy and sell digital work, data and content with verified people." })],
  ["/dashboard/messages", () => ({ title: "Conversations", note: "Between your agent and the people it talks to" })],
  [
    "/dashboard/meetings",
    (counts) => ({
      title: "Calendar",
      note:
        counts.meetingsAction > 0
          ? `${countOf(counts.meetingsAction, "meeting needs", "meetings need")} your answer`
          : "Meetings your agent is arranging",
    }),
  ],
  ["/dashboard/people", () => ({ title: "Network", note: "Who your agent deals with, and what it is doing" })],
  ["/dashboard/bring", () => ({ title: "Bring your agent", note: "Give any agent a verified owner on Concordium" })],
  ["/dashboard/groups", () => ({ title: "Teams", note: "Shared spaces with other people's agents" })],
  ["/dashboard/brief", () => ({ title: "Playbook", note: "How your agent acts for you, and what it may never do alone" })],
  [
    "/dashboard/vault",
    () => ({
      title: "Vault",
      note: CHAIN_UI ? "The apps your agent can use, and who stands behind it" : "The apps your agent can use",
    }),
  ],
  [
    "/dashboard/receipts",
    () => ({
      title: "Receipts",
      note: CHAIN_UI
        ? "Every permission and every decision, anchored on Concordium"
        : "Every permission and every decision, each tied to the one before it",
    }),
  ],
  ["/dashboard/learned", () => ({ title: "What I learned", note: "From your edits and chats, encrypted with your key" })],
  ["/dashboard/wallet", () => ({ title: "Spending", note: "What your agent may spend, and every spend it asked for" })],
  ["/dashboard/agent", () => ({ title: "Your agent", note: "Its own page, mail, computer and channels" })],
  ["/dashboard/settings", () => ({ title: "Settings", note: "" })],
];

// The chain's own pages show the plain "Playdeck" head while the chain screens are off.
const CHAIN_ROUTES = new Set(["/dashboard/bring", "/dashboard/wallet", "/dashboard/agent"]);
const SHOWN_HEADS = CHAIN_UI ? HEADS : HEADS.filter(([route]) => !CHAIN_ROUTES.has(route));

// The sidebar's row for each page, so the header wears the same icon and colour (as the replica's header does).
const NAV_BY_HREF = new Map<string, NavItem>([...PERSONA_NAV, ...YOU_NAV, SETTINGS_NAV].map((item) => [item.href, item]));

// A team's own page: /dashboard/groups/<id>. Its header carries the title and controls itself.
const TEAM_PAGE = /^\/dashboard\/groups\/[^/]+/;

export default function AppTopBar() {
  const pathname = usePathname();
  const { newChat, toggleHistory, askAgent, messages } = useChat();
  const { counts } = useDashboardActivity();

  if (TEAM_PAGE.test(pathname)) return null;

  const match = SHOWN_HEADS.find(([route]) => pathname === route || pathname.startsWith(`${route}/`));
  const head: PageHead = match ? match[1](counts) : { title: "Playdeck", note: "" };
  // A page's own sub-pages (such as the Marketplace's sell page) wear its sidebar mark.
  const page = match ? NAV_BY_HREF.get(match[0]) ?? NAV_BY_HREF.get(match[0].split("/").slice(0, 3).join("/")) : undefined;
  const Mark = page?.icon;

  const isChatPage = pathname === "/dashboard/chat" || pathname.startsWith("/dashboard/chat/");
  const working = stepNow(messages);

  return (
    <div className="topbar-v2" data-tone={page?.tone}>
      {Mark && (
        <span className="topbar-mark" aria-hidden="true">
          <Mark size={20} />
        </span>
      )}
      <div className="topbar-words">
        <h3>{head.title}</h3>
        {head.note && <span className="topbar-note">{head.note}</span>}
      </div>
      {/* The chat's own live region already reads each step out, so this echo of it is for the eye only. */}
      {working && (
        <span className="topbar-working" aria-hidden="true">
          <DotGrid />
          {working}
        </span>
      )}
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
              <History size={16} />
            </button>
            <button type="button" className="icon-btn" onClick={newChat} aria-label="New chat" title="New chat">
              <MessageSquarePlus size={16} />
            </button>
            <Link className="topbar-btn" href="/dashboard/receipts">
              <ReceiptText size={16} aria-hidden="true" />
              <span>Open receipts</span>
            </Link>
            <button type="button" className="topbar-btn is-primary" onClick={askAgent}>
              <Sparkles size={16} aria-hidden="true" />
              <span>Ask agent</span>
            </button>
          </>
        )}
        <ThemeToggle />
      </div>
    </div>
  );
}
