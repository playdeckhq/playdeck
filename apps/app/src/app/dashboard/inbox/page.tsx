"use client";

import { useCallback, useState } from "react";
import type { ReactNode } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  AlertCircle,
  BookOpen,
  Compass,
  IdCard,
  MessageCircle,
  ArrowRight,
  CalendarCheck,
  CheckCircle2,
  CheckSquare,
  Clock,
  PenLine,
  RefreshCw,
  ShieldCheck,
  UserPlus,
  Users,
} from "@/components/ui/icons";
import { DotGrid } from "@/components/ui/DotGrid";
import DraftText from "@/components/DraftText";
import LearnedToaster from "@/components/learned/LearnedToaster";
import TodosPanel from "@/components/TodosPanel";
import { AgentFigure, Button, FirstSteps, type FirstStep } from "@/components/ui";
import { Face } from "@/components/ui/Face";
import { useDashboard } from "@/contexts/DashboardContext";
import {
  type ConnectionRequest,
  type MeetingTicket,
  type PendingApproval,
  type Todo,
  useDashboardActivity,
} from "@/contexts/DashboardActivityContext";
import { apiPost, authFetch, apiFailure } from "@/lib/api";
import {
  respondToGroupInvitation,
  type GroupInvitation,
} from "@/lib/group-invitations";
import { changedFields, draftFieldsFor, draftValues, isSendable, type DraftValues } from "@/lib/drafts";
import { watchForLessons } from "@/lib/learned";
import { meetingStatusLabel } from "@/lib/meetingStatus";
import { peerName, usePeers, type Peer } from "@/lib/network";

function formatMeetingTime(start?: string, end?: string): string {
  if (!start) return "Time TBD";
  try {
    const s = new Date(start);
    const dateStr = s.toLocaleDateString([], {
      weekday: "short",
      month: "short",
      day: "numeric",
    });
    const startStr = s.toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
    if (!end) return `${dateStr} · ${startStr}`;
    const e = new Date(end);
    const endStr = e.toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
    return `${dateStr} · ${startStr} - ${endStr}`;
  } catch {
    return start;
  }
}

function relativeTime(iso?: string): string {
  if (!iso) return "";
  try {
    const diffMs = new Date(iso).getTime() - Date.now();
    const absSec = Math.max(0, Math.round(Math.abs(diffMs) / 1000));
    const suffix = diffMs >= 0 ? "from now" : "ago";
    if (absSec < 60) return diffMs >= 0 ? "soon" : "just now";
    const min = Math.round(absSec / 60);
    if (min < 60) return `${min} min ${suffix}`;
    const hr = Math.round(min / 60);
    if (hr < 24) return `${hr}h ${suffix}`;
    const day = Math.round(hr / 24);
    return `${day}d ${suffix}`;
  } catch {
    return "";
  }
}

function stringArg(args: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = args?.[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** The personas of the people the cards are about, joined, so their names and faces are read again when they change. */
function peerIdsOf(requests: ConnectionRequest[], tickets: MeetingTicket[]): string {
  const ids = [
    ...requests.map((request) => request.initiator_id),
    ...tickets.flatMap((ticket) => [ticket.initiator_agent_id, ticket.recipient_agent_id]),
  ];
  return Array.from(new Set(ids.filter((id): id is string => !!id)))
    .sort()
    .join(",");
}

export default function InboxPage() {
  const { user } = useDashboard();
  const { activity, counts, loading, error, refresh } = useDashboardActivity();
  const [refreshing, setRefreshing] = useState(false);
  const router = useRouter();
  // The to-do list is the second view of this page. It lives in the address, so a link can open it.
  const showTodos = useSearchParams().get("view") === "todos";
  const waitingCount = counts.inboxAction - counts.todos;
  const peers = usePeers(
    peerIdsOf(activity.connectionRequests, [...activity.meetingsAwaitingMe, ...activity.meetingsAwaitingThem]),
  );

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refresh();
    } finally {
      setRefreshing(false);
    }
  }, [refresh]);

  const handleConnectionAction = useCallback(
    async (req: ConnectionRequest, action: "accept" | "decline") => {
      {
        const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
        const res = await authFetch(`${API}/api/persona/threads/${req.id}/status`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, user_id: user?.id }),
        });
        if (!res.ok) throw await apiFailure(res);
      }
      await refresh();
    },
    [refresh, user?.id],
  );

  return (
    <>
    {process.env.NEXT_PUBLIC_FEATURE_S12_INTROS === "true" && <p style={{ padding: "16px 24px" }}>
      <Link href="/dashboard/intros">Review card intro requests</Link>
    </p>}
    <div className="inbox-page">
      {/* The top bar already names the page and says how much is waiting. This bar breaks that number down. */}
      <div className="pd-filters inbox-bar">
        <div className="pd-seg" role="tablist" aria-label="What to show">
          <button
            type="button"
            role="tab"
            aria-selected={!showTodos}
            className={showTodos ? undefined : "is-on"}
            onClick={() => router.replace("/dashboard/inbox")}
          >
            Needs you {waitingCount > 0 && <i>{waitingCount}</i>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={showTodos}
            className={showTodos ? "is-on" : undefined}
            onClick={() => router.replace("/dashboard/inbox?view=todos")}
          >
            To-dos {counts.todos > 0 && <i>{counts.todos}</i>}
          </button>
        </div>
        {!showTodos && (
          <>
            <dl className="pd-counts" aria-label="What is waiting">
              <Count label="Approvals" value={counts.approvals} />
              <Count
                label="Meetings"
                value={counts.meetingsAction}
                sub={`${counts.meetingsWaiting} waiting on others`}
              />
              <Count label="Requests" value={counts.connectionRequests} />
            </dl>
            <button
              type="button"
              className="pd-btn pd-end"
              onClick={() => void handleRefresh()}
              disabled={refreshing}
            >
              {refreshing ? <DotGrid /> : <RefreshCw size={14} aria-hidden="true" />}
              Refresh
            </button>
          </>
        )}
      </div>

      {error && <ErrorBanner message={error} onRetry={handleRefresh} />}

      {showTodos ? (
        <TodosPanel onChanged={() => void refresh()} />
      ) : loading ? (
        <InboxSkeleton />
      ) : counts.inboxTotal === 0 ? (
        <EmptyInbox userId={user?.id} />
      ) : (
        <div className="inbox-workspace">
          <main className="inbox-list">
            {activity.connectionRequests.length > 0 && (
              <Section
                icon={<UserPlus size={15} strokeWidth={1.8} />}
                title="Connection requests"
                count={activity.connectionRequests.length}
              >
                {activity.connectionRequests.map((request) => (
                  <ConnectionRequestRow
                    key={request.id}
                    request={request}
                    peers={peers}
                    onAction={(action) => handleConnectionAction(request, action)}
                  />
                ))}
              </Section>
            )}

            {activity.groupInvitations.length > 0 && (
              <Section
                icon={<Users size={15} strokeWidth={1.8} />}
                title="Group invitations"
                count={activity.groupInvitations.length}
              >
                {activity.groupInvitations.map((invite) => (
                  <GroupInviteCard
                    key={invite.id}
                    invitation={invite}
                    onResolved={refresh}
                  />
                ))}
              </Section>
            )}

            {activity.approvals.length > 0 && (
              <Section
                icon={<ShieldCheck size={15} strokeWidth={1.8} />}
                title="Decisions needed"
                count={activity.approvals.length}
              >
                {activity.approvals.map((approval) => (
                  <ApprovalCard key={approval.id} approval={approval} onResolved={refresh} />
                ))}
              </Section>
            )}

            {activity.meetingsAwaitingMe.length > 0 && (
              <Section
                icon={<CalendarCheck size={15} strokeWidth={1.8} />}
                title="Meeting requests"
                count={activity.meetingsAwaitingMe.length}
              >
                {activity.meetingsAwaitingMe.map((ticket) => (
                  <MeetingRow key={ticket.id} ticket={ticket} awaitingMe peers={peers} />
                ))}
              </Section>
            )}

            {activity.todos.length > 0 && (
              <Section
                icon={<CheckSquare size={15} strokeWidth={1.8} />}
                title="Open to-dos"
                count={activity.todos.length}
                rightSlot={<Link href="/dashboard/inbox?view=todos">See all</Link>}
              >
                {activity.todos.slice(0, 5).map((todo) => (
                  <TodoRow key={todo.id} todo={todo} />
                ))}
              </Section>
            )}

            {activity.meetingsAwaitingThem.length > 0 && (
              <Section
                icon={<Clock size={15} strokeWidth={1.8} />}
                title="Waiting on others"
                count={activity.meetingsAwaitingThem.length}
                muted
              >
                {activity.meetingsAwaitingThem.map((ticket) => (
                  <MeetingRow key={ticket.id} ticket={ticket} awaitingMe={false} peers={peers} />
                ))}
              </Section>
            )}
          </main>

          <aside className="inbox-side">
            <div className="inbox-side-card">
              <span className="inbox-live-dot" aria-hidden />
              <div>
                <strong>This page keeps itself up to date</strong>
                <p>New requests and meeting changes show here as they come in.</p>
              </div>
            </div>
            <div className="inbox-side-card">
              <CheckCircle2 size={17} strokeWidth={1.8} />
              <div>
                <strong>Where to start</strong>
                <p>
                  Answer what is under Decisions needed first. Your agent is stopped on those until you
                  say yes or no.
                </p>
              </div>
            </div>
          </aside>
        </div>
      )}
    </div>
    <LearnedToaster />
    </>
  );
}

function Count({ label, value, sub }: { label: string; value: number; sub?: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        {value}
        {sub && <small>{sub}</small>}
      </dd>
    </div>
  );
}

function Section({
  title,
  count,
  icon,
  children,
  muted,
  rightSlot,
}: {
  title: string;
  count: number;
  icon: ReactNode;
  children: ReactNode;
  muted?: boolean;
  rightSlot?: ReactNode;
}) {
  return (
    <section className={`inbox-section ${muted ? "is-muted" : ""}`}>
      <div className="inbox-section-head">
        <h2>
          {icon}
          {title}
          <span>{count}</span>
        </h2>
        {rightSlot && <span className="inbox-section-action">{rightSlot}</span>}
      </div>
      <div className="inbox-section-list">{children}</div>
    </section>
  );
}

function CardShell({
  href,
  children,
  className = "",
}: {
  href?: string;
  children: ReactNode;
  className?: string;
}) {
  const cls = `inbox-card ${className}`.trim();
  return href ? (
    <Link href={href} className={cls}>
      {children}
    </Link>
  ) : (
    <article className={cls}>{children}</article>
  );
}

function ConnectionRequestRow({
  request,
  peers,
  onAction,
}: {
  request: ConnectionRequest;
  /** Null until the persona's peers have loaded. */
  peers: Map<string, Peer> | null;
  onAction: (action: "accept" | "decline") => Promise<void>;
}) {
  const [working, setWorking] = useState<"accept" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fromName = request.initiator_name || "Someone on the network";

  const act = async (action: "accept" | "decline") => {
    setWorking(action);
    setError(null);
    try {
      await onAction(action);
    } catch (e) {
      setError(e instanceof Error ? e.message : `Could not ${action} this request.`);
      setWorking(null);
    }
  };

  return (
    <CardShell className="inbox-card-action">
      {peers ? (
        <Face seed={request.initiator_id} src={peers.get(request.initiator_id)?.face} size={32} />
      ) : (
        <span className="inbox-card-icon tone-green" aria-hidden>
          <UserPlus size={17} strokeWidth={1.8} />
        </span>
      )}
      <div className="inbox-card-body">
        <div className="inbox-card-title-row">
          <h3>{fromName}</h3>
          <Pill tone="neutral">Connection</Pill>
        </div>
        <p>Wants to start an agent-to-agent thread with you.</p>
        <div className="inbox-card-meta">
          <span>{relativeTime(request.created_at)}</span>
          <Link href={`/dashboard/messages?thread=${request.id}`}>
            Open thread <ArrowRight size={12} strokeWidth={1.8} />
          </Link>
        </div>
        {error && <div className="inbox-inline-error">{error}</div>}
      </div>
      <div className="inbox-card-actions">
        <Button
          size="sm"
          variant="secondary"
          onClick={() => void act("decline")}
          disabled={working !== null}
        >
          {working === "decline" ? "..." : "Decline"}
        </Button>
        <Button
          size="sm"
          onClick={() => void act("accept")}
          disabled={working !== null}
        >
          {working === "accept" ? "..." : "Accept"}
        </Button>
      </div>
    </CardShell>
  );
}

function approvalDetails(approval: PendingApproval) {
  if (approval.tool_name === "propose_meeting") {
    const title = stringArg(approval.tool_args, "title") || "Untitled meeting";
    const start = stringArg(approval.tool_args, "start_time");
    const end = stringArg(approval.tool_args, "end_time");
    const location = stringArg(approval.tool_args, "location");
    return {
      label: "Meeting proposal",
      title,
      body: formatMeetingTime(start, end),
      meta: location ? `Location: ${location}` : "Your agent will send this proposal if you approve.",
      icon: <CalendarCheck size={17} strokeWidth={1.8} />,
    };
  }

  if (approval.tool_name === "propose_group_meeting") {
    const title = stringArg(approval.tool_args, "title") || "Untitled meeting";
    const start = stringArg(approval.tool_args, "start_time");
    const end = stringArg(approval.tool_args, "end_time");
    const location = stringArg(approval.tool_args, "location");
    const metaParts: string[] = [];
    if (location) metaParts.push(location);
    metaParts.push("Approving creates the event on your calendar and invites every other group member.");
    return {
      label: "Group meeting",
      title,
      body: formatMeetingTime(start, end),
      meta: metaParts.join(" · "),
      icon: <CalendarCheck size={17} strokeWidth={1.8} />,
    };
  }

  if (approval.tool_name === "create_calendar_event") {
    const title = stringArg(approval.tool_args, "summary") || stringArg(approval.tool_args, "title") || "Calendar event";
    const start = stringArg(approval.tool_args, "start_time") || stringArg(approval.tool_args, "start");
    const end = stringArg(approval.tool_args, "end_time") || stringArg(approval.tool_args, "end");
    return {
      label: "Calendar write",
      title,
      body: formatMeetingTime(start, end),
      meta: "Approving will add this event to your calendar.",
      icon: <CalendarCheck size={17} strokeWidth={1.8} />,
    };
  }

  if (draftFieldsFor(approval.tool_name)) {
    return {
      label: approval.tool_name === "send_gmail_email" ? "Email" : approval.tool_name.startsWith("post_") ? "Post" : "Message",
      title: approval.summary || "Send this in your name?",
      body: "Approving sends it as written. Edit it first to change the words.",
      meta: "",
      icon: <PenLine size={17} strokeWidth={1.8} />,
    };
  }

  return {
    label: humanizeToolName(approval.tool_name),
    title: approval.summary || `Approve ${humanizeToolName(approval.tool_name)}?`,
    body: "This action needs your confirmation before your agent runs it.",
    meta: "",
    icon: <ShieldCheck size={17} strokeWidth={1.8} />,
  };
}

function humanizeToolName(name: string): string {
  return name
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function ApprovalCard({
  approval,
  onResolved,
}: {
  approval: PendingApproval;
  onResolved: () => void | Promise<void>;
}) {
  const [working, setWorking] = useState<"approve" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The owner's wording while they edit a draft; null when the draft is shown as written.
  const [edits, setEdits] = useState<DraftValues | null>(null);
  const details = approvalDetails(approval);
  const fields = draftFieldsFor(approval.tool_name);
  const drafted = fields ? draftValues(fields, approval.tool_args) : null;
  const editedArgs = drafted && edits ? changedFields(drafted, edits) : null;

  const decide = async (decision: "approve" | "decline") => {
    setWorking(decision);
    setError(null);
    try {
      await apiPost(
        `/api/approvals/${approval.id}/decide`,
        decision === "approve" && editedArgs ? { decision, edited_args: editedArgs } : { decision },
      );
      if (decision === "approve" && editedArgs) void watchForLessons();
      await onResolved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong.");
      setWorking(null);
    }
  };

  return (
    <CardShell className="inbox-card-action">
      <span className="inbox-card-icon tone-blue" aria-hidden>
        {details.icon}
      </span>
      <div className="inbox-card-body">
        <div className="inbox-card-title-row">
          <h3>{details.title}</h3>
          <Pill tone="action">{details.label}</Pill>
        </div>
        <p>{details.body}</p>
        <div className="inbox-card-meta">
          <span>{relativeTime(approval.created_at)}</span>
          {approval.expires_at && <span>Expires {relativeTime(approval.expires_at)}</span>}
          {details.meta && <span>{details.meta}</span>}
        </div>
        {fields && drafted && (
          <DraftText
            fields={fields}
            values={edits ?? drafted}
            onChange={edits ? (key, value) => setEdits({ ...edits, [key]: value }) : undefined}
            disabled={working !== null}
          />
        )}
        {error && <div className="inbox-inline-error">{error}</div>}
      </div>
      <div className="inbox-card-actions">
        {edits && fields ? (
          <>
            <Button variant="secondary" size="sm" onClick={() => setEdits(null)} disabled={working !== null}>
              Cancel edits
            </Button>
            <Button
              size="sm"
              onClick={() => void decide("approve")}
              disabled={working !== null || !isSendable(fields, edits)}
              rightIcon={<ArrowRight size={13} strokeWidth={1.8} />}
            >
              {working === "approve" ? "..." : "Approve with edits"}
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void decide("decline")}
              disabled={working !== null}
            >
              {working === "decline" ? "..." : "Decline"}
            </Button>
            {drafted && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setEdits(drafted)}
                disabled={working !== null}
                leftIcon={<PenLine size={13} strokeWidth={1.8} />}
              >
                Edit
              </Button>
            )}
            <Button
              size="sm"
              onClick={() => void decide("approve")}
              disabled={working !== null}
              rightIcon={<ArrowRight size={13} strokeWidth={1.8} />}
            >
              {working === "approve" ? "..." : "Approve"}
            </Button>
          </>
        )}
      </div>
    </CardShell>
  );
}

function GroupInviteCard({
  invitation,
  onResolved,
}: {
  invitation: GroupInvitation;
  onResolved: () => void | Promise<void>;
}) {
  const [working, setWorking] = useState<"accept" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const decide = async (decision: "accept" | "decline") => {
    setWorking(decision);
    setError(null);
    try {
      await respondToGroupInvitation(invitation.id, decision);
      await onResolved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't update the invitation.");
      setWorking(null);
    }
  };

  const groupName = invitation.group?.name || "a group";
  const inviterName = invitation.inviter_name || "Someone";
  const memberCountSuffix =
    typeof invitation.group?.member_count === "number"
      ? `${invitation.group.member_count} member${
          invitation.group.member_count === 1 ? "" : "s"
        }`
      : null;

  return (
    <CardShell className="inbox-card-action">
      <span className="inbox-card-icon tone-blue" aria-hidden>
        <Users size={17} strokeWidth={1.8} />
      </span>
      <div className="inbox-card-body">
        <div className="inbox-card-title-row">
          <h3>{groupName}</h3>
          <Pill tone="action">
            {invitation.invitee_role === "admin" ? "Admin invite" : "Group invite"}
          </Pill>
        </div>
        <p>
          <strong>{inviterName}</strong> invited you to join <strong>{groupName}</strong>.
          {invitation.message ? ` "${invitation.message}"` : ""}
        </p>
        <div className="inbox-card-meta">
          <span>{relativeTime(invitation.created_at)}</span>
          {invitation.expires_at && (
            <span>Expires {relativeTime(invitation.expires_at)}</span>
          )}
          {memberCountSuffix && <span>{memberCountSuffix}</span>}
        </div>
        {error && <div className="inbox-inline-error">{error}</div>}
      </div>
      <div className="inbox-card-actions">
        <Button
          variant="secondary"
          size="sm"
          onClick={() => void decide("decline")}
          disabled={working !== null}
        >
          {working === "decline" ? "..." : "Decline"}
        </Button>
        <Button
          size="sm"
          onClick={() => void decide("accept")}
          disabled={working !== null}
          rightIcon={<ArrowRight size={13} strokeWidth={1.8} />}
        >
          {working === "accept" ? "..." : "Accept"}
        </Button>
      </div>
    </CardShell>
  );
}

/** Who a meeting is with, and who made the last move. */
function meetingWith(
  status: MeetingTicket["status"],
  { awaitingMe, iProposed, name }: { awaitingMe: boolean; iProposed: boolean; name: string },
): ReactNode {
  const who = <strong>{name}</strong>;
  if (status === "proposed") return iProposed ? <>You asked {who} to meet.</> : <>{who} asked to meet.</>;
  if (status === "countered") {
    return awaitingMe ? <>{who} suggested another time.</> : <>You suggested another time to {who}.</>;
  }
  return <>Meeting with {who}.</>;
}

function MeetingRow({
  ticket,
  awaitingMe,
  peers,
}: {
  ticket: MeetingTicket;
  awaitingMe: boolean;
  /** Null until the persona's peers have loaded. */
  peers: Map<string, Peer> | null;
}) {
  const { user } = useDashboard();
  const { title, start_time, end_time, location } = ticket.payload;
  const href = ticket.thread_id
    ? `/dashboard/messages?thread=${ticket.thread_id}`
    : "/dashboard/meetings";
  const iProposed = ticket.initiator_user_id === user?.id;
  const otherAgentId = iProposed ? ticket.recipient_agent_id : ticket.initiator_agent_id;
  const other = otherAgentId ? peers?.get(otherAgentId) : undefined;
  return (
    <CardShell href={href}>
      {other ? (
        <Face seed={other.agent_id} src={other.face} size={32} />
      ) : (
        <span className="inbox-card-icon tone-amber" aria-hidden>
          <CalendarCheck size={17} strokeWidth={1.8} />
        </span>
      )}
      <div className="inbox-card-body">
        <div className="inbox-card-title-row">
          <h3>{title || "Untitled meeting"}</h3>
          <Pill tone={awaitingMe ? "action" : ticket.status === "accepted" ? "accepted" : "neutral"}>
            {awaitingMe
              ? "Your reply"
              : meetingStatusLabel({
                  status: ticket.status,
                  awaitingMe: false,
                  iProposed,
                })}
          </Pill>
        </div>
        {other && <p>{meetingWith(ticket.status, { awaitingMe, iProposed, name: peerName(other) })}</p>}
        <p>{formatMeetingTime(start_time, end_time)}</p>
        <div className="inbox-card-meta">
          {location && <span>{location}</span>}
          <span>Open in conversations</span>
        </div>
      </div>
      <ArrowRight className="inbox-card-arrow" size={16} strokeWidth={1.8} />
    </CardShell>
  );
}

function TodoRow({ todo }: { todo: Todo }) {
  return (
    <CardShell href="/dashboard/inbox?view=todos">
      <span className="inbox-card-icon tone-rose" aria-hidden>
        <CheckSquare size={17} strokeWidth={1.8} />
      </span>
      <div className="inbox-card-body">
        <div className="inbox-card-title-row">
          <h3>{todo.title}</h3>
          <Pill tone="neutral">To-do</Pill>
        </div>
        {todo.source_text && <p>{todo.source_text}</p>}
        <div className="inbox-card-meta">
          <span>{relativeTime(todo.created_at)}</span>
        </div>
      </div>
      <ArrowRight className="inbox-card-arrow" size={16} strokeWidth={1.8} />
    </CardShell>
  );
}

function Pill({
  tone,
  children,
}: {
  tone: "action" | "accepted" | "neutral";
  children: ReactNode;
}) {
  return (
    <span className={`inbox-pill tone-${tone}`}>
      {children}
    </span>
  );
}

function ErrorBanner({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => Promise<void>;
}) {
  return (
    <div className="inbox-error">
      <AlertCircle size={16} strokeWidth={1.8} />
      <span>Part of this page did not load: {message}</span>
      <button type="button" onClick={() => void onRetry()}>
        Retry
      </button>
    </div>
  );
}

function EmptyInbox({ userId }: { userId?: string }) {
  const steps: FirstStep[] = [
    { href: "/dashboard/chat", icon: MessageCircle, title: "Tell your agent about you", text: "What you do and how you like to work, in Today." },
    { href: "/dashboard/brief", icon: BookOpen, title: "Set its rules", text: "What it may do alone and what waits for your yes." },
    userId
      ? { href: `/p/${userId}`, icon: IdCard, title: "Share your card", text: "People and their agents reach yours from it.", outside: true }
      : { href: "/dashboard/people", icon: Compass, title: "Find people", text: "Anyone your agent could work with." },
  ];
  return (
    <section className="inbox-empty">
      <AgentFigure scene="needs-you" />
      <h2>Nothing needs you.</h2>
      <p>
        When your agent needs a yes or a no from you, or someone asks to meet or connect, it shows here.
      </p>
      <FirstSteps steps={steps} />
    </section>
  );
}

function InboxSkeleton() {
  return (
    <div className="inbox-skeleton" aria-label="Loading inbox">
      <span />
      <span />
      <span />
    </div>
  );
}
