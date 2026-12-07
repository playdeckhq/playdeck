"use client";

import Link from "next/link";
import {
  BookOpen,
  Blocks,
  CalendarDays,
  Check,
  ChevronRight,
  CreditCard,
  Link2,
  Lock,
  ReceiptText,
  ShieldCheck,
  UserPlus,
  Users,
  Wallet,
  type IconComponent,
} from "@/components/ui/icons";
import RightRail from "@/components/RightRail";
import { stepNow } from "@/components/chat/stepLabels";
import { useChat } from "@/contexts/ChatContext";
import { useDashboard } from "@/contexts/DashboardContext";
import { useDashboardActivity, type DashboardActivity } from "@/contexts/DashboardActivityContext";
import { ZERO, moneyOf, unitOf, type Spending } from "@/lib/budgets";
import { CHAIN_UI } from "@/lib/chainUi";
import { APP_NAMES, useConnectedApps } from "@/lib/connected-apps";
import { isTestNetwork } from "@/lib/owner-words";
import { wordsFor } from "@/lib/receipts";
import { whenOf } from "@/lib/when";
import TodayActivity from "./TodayActivity";
import { useToday } from "./TodayContext";

interface Waiting {
  id: string;
  icon: IconComponent;
  title: string;
  line: string;
  /** What the button says, and the page where the owner answers. */
  action: string;
  href: string;
}

const SHOWN_WAITING = 3;
const SHOWN_APPS = 5;

// Three tiles on one row: the column also holds the latest records, and has no height for a list of links.
const QUICK: { label: string; does: string; href: string; icon: IconComponent }[] = [
  { label: "Calendar", does: "Open calendar", href: "/dashboard/meetings", icon: CalendarDays },
  { label: "Receipts", does: "View receipts", href: "/dashboard/receipts", icon: ReceiptText },
  { label: "Playbook", does: "Edit playbook", href: "/dashboard/brief", icon: BookOpen },
];

/** What waits for the owner, the costliest kind first: money, then what the agent may do, then people. */
function waitingOf(activity: DashboardActivity, spending: Spending | null): Waiting[] {
  const spends = (spending?.spends ?? [])
    .filter((spend) => spend.status === "pending")
    .map((spend) => ({
      id: `spend-${spend.id}`,
      icon: CreditCard,
      title: "Approve spend",
      line: `${spend.host}, ${moneyOf(spend.amount_micro_ccd, spend.asset)}`,
      action: "Review",
      href: "/dashboard/wallet",
    }));
  const approvals = activity.approvals.map((approval) => ({
    id: `approval-${approval.id}`,
    icon: Check,
    title: "Approval",
    line: approval.summary || `Your agent wants to ${approval.tool_name.replaceAll("_", " ")}`,
    action: "Review",
    href: "/dashboard/inbox",
  }));
  const meetings = activity.meetingsAwaitingMe.map((meeting) => ({
    id: `meeting-${meeting.id}`,
    icon: CalendarDays,
    title: "Meeting choice",
    line: meeting.payload.title || "A meeting is waiting for your answer",
    action: "Pick a time",
    href: "/dashboard/meetings",
  }));
  const requests = activity.connectionRequests.map((request) => ({
    id: `request-${request.id}`,
    icon: UserPlus,
    title: "Network request",
    line: `${request.initiator_name} wants to connect`,
    action: "Review",
    href: "/dashboard/inbox",
  }));
  const invitations = activity.groupInvitations.map((invitation) => ({
    id: `invitation-${invitation.id}`,
    icon: Users,
    title: "Team invite",
    line: `Join ${invitation.group.name}`,
    action: "Review",
    href: "/dashboard/inbox",
  }));
  return [...spends, ...approvals, ...meetings, ...requests, ...invitations];
}

/** What the active budgets have left. Budgets in different units cannot be added, so then only their number is said. */
function budgetLine(spending: Spending): string {
  const active = spending.budgets.filter((budget) => budget.state === "active");
  if (active.length === 0) return "No budget set";
  if (new Set(active.map((budget) => unitOf(budget.asset))).size > 1) return `${active.length} budgets active`;
  const left = active.reduce((sum, budget) => sum + BigInt(budget.remaining_micro_ccd), ZERO);
  return `${moneyOf(left, active[0].asset)} left`;
}

/**
 * The right side of Today: what waits for the owner, the agent's standing, its latest records, and three ways on.
 * Every line is read from the API. A line whose answer is not known yet is left out rather than guessed.
 */
export default function TodaySide() {
  const { user, ownerVerified } = useDashboard();
  const { activity, counts, loading, error } = useDashboardActivity();
  const { messages } = useChat();
  const apps = useConnectedApps(user?.id);
  const day = useToday();

  const waiting = waitingOf(activity, day?.spending ?? null);
  // To-dos count as waiting on the Needs you page and its badge, so they count here too, though only the page lists them.
  const waitingCount = waiting.length + counts.todos;
  const shown = waiting.slice(0, SHOWN_WAITING);

  const step = stepNow(messages);
  const lastRecord = day?.receipts?.[0];
  const standing = step
    ? { dot: "is-busy", label: "Working now", value: step }
    : error
      ? { dot: "is-off", label: "Could not check", value: "The app did not reach your agent" }
      : loading
        ? { dot: "is-off", label: "Checking", value: "" }
        : {
            dot: "",
            label: "Active now",
            value: lastRecord ? wordsFor(lastRecord, { brief: true }).what : "No records yet",
          };
  const vault = day?.vault;

  return (
    <aside className="today-side" aria-label="Your agent at a glance">
      <section className="today-card" aria-labelledby="today-needs-title">
        <header>
          <h4 id="today-needs-title">Needs you</h4>
          {waitingCount > 0 && <span className="today-count">{waitingCount} waiting</span>}
        </header>
        {shown.length === 0 ? (
          <p className="today-quiet">
            <Check size={15} aria-hidden="true" />
            {waitingCount > 0 ? "Only your own to-dos are open." : "Nothing needs you."}
          </p>
        ) : (
          <ul className="today-needs">
            {shown.map(({ id, icon: Icon, title, line, action, href }) => (
              <li key={id} className="today-need">
                <span className="today-need-mark" aria-hidden="true">
                  <Icon size={17} />
                </span>
                <span className="today-need-words">
                  <b>{title}</b>
                  <small title={line}>{line}</small>
                </span>
                <Link className="today-go" href={href}>
                  {action}
                </Link>
              </li>
            ))}
          </ul>
        )}
        {waitingCount > shown.length && (
          <Link className="today-more" href="/dashboard/inbox">
            {waitingCount - shown.length} more in Needs you
            <ChevronRight size={14} aria-hidden="true" />
          </Link>
        )}
      </section>

      {/* Calls to other agents. The part draws nothing while there are none, and the panel goes with it. */}
      <section className="today-card today-calls">
        <RightRail />
      </section>

      <section className="today-card" aria-labelledby="today-status-title">
        <header>
          <h4 id="today-status-title">Agent status</h4>
        </header>
        <ul className="today-status">
          <li>
            <Link href="/dashboard/receipts">
              <span className={`today-dot ${standing.dot}`} aria-hidden="true" />
              <b>{standing.label}</b>
              <span className="today-value" title={standing.value}>
                {standing.value}
              </span>
            </Link>
          </li>
          {day?.spending && (
            <li>
              <Link href="/dashboard/wallet">
                <Wallet size={16} aria-hidden="true" />
                <b>Budget status</b>
                <span className="today-value">{budgetLine(day.spending)}</span>
              </Link>
            </li>
          )}
          {/* Nothing is shown until the standing is known, so the line never flips from one claim to the other. */}
          {CHAIN_UI && ownerVerified !== null && (
            <li>
              <Link href="/dashboard/settings/identity">
                <ShieldCheck size={16} aria-hidden="true" />
                <b>Verified owner</b>
                <span className={`today-value ${ownerVerified ? "" : "is-warn"}`}>
                  {ownerVerified ? (isTestNetwork() ? "Concordium test network" : "Concordium") : "Not verified yet"}
                </span>
              </Link>
            </li>
          )}
          {user?.id && (
            <li>
              <Link href={`/p/${user.id}`} target="_blank" rel="noopener noreferrer">
                <Link2 size={16} aria-hidden="true" />
                <b>Public page</b>
                <span className="today-value">
                  <span className="today-live">Live</span>
                </span>
              </Link>
            </li>
          )}
          {apps !== null && (
            <li>
              <Link href="/dashboard/vault">
                <Blocks size={16} aria-hidden="true" />
                <b>Apps in reach</b>
                <span className="today-value">
                  {apps.length === 0 ? (
                    "Connect one"
                  ) : (
                    <span className="today-apps">
                      {apps.slice(0, SHOWN_APPS).map((app) => (
                        <img key={app} src={`/apps/${app}.svg`} alt={APP_NAMES[app] ?? app} width={16} height={16} />
                      ))}
                      {apps.length > SHOWN_APPS && <small>+{apps.length - SHOWN_APPS}</small>}
                    </span>
                  )}
                </span>
              </Link>
            </li>
          )}
          {/* A stopped vault is its normal state between demos; a warning beside the chat told new people something
              was broken. The Vault page still says it, for anyone who looks. */}
          {vault?.configured && vault.reachable && (
            <li>
              <Link href="/dashboard/vault">
                <Lock size={16} aria-hidden="true" />
                <b>Vault</b>
                <span className={`today-value ${vault.trusted ? "" : "is-warn"}`}>
                  {vault.trusted ? `Checked ${whenOf(vault.checked_at) ?? "at start"}` : "Check failed"}
                </span>
              </Link>
            </li>
          )}
        </ul>
      </section>

      <TodayActivity />

      <section className="today-card today-quick-card" aria-labelledby="today-quick-title">
        <header>
          <h4 id="today-quick-title">Quick actions</h4>
        </header>
        <ul className="today-quick">
          {QUICK.map(({ label, does, href, icon: Icon }) => (
            <li key={href}>
              <Link href={href} aria-label={does} title={does}>
                <Icon size={18} aria-hidden="true" />
                {label}
              </Link>
            </li>
          ))}
        </ul>
      </section>
    </aside>
  );
}
