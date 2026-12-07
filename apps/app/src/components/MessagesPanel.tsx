"use client";

import { useCallback, useEffect, useState, useRef } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  ArrowUp,
  BookOpen,
  CalendarDays,
  Compass,
  Check,
  Info,
  MapPin,
  PenLine,
  Search,
  Settings,
  Sun,
  X,
} from "@/components/ui/icons";
import type { User } from "@supabase/supabase-js";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import AddToCalendar from "@/components/AddToCalendar";
import { useNow } from "@/components/network/hooks";
import { AgentFigure } from "@/components/ui/AgentFigure";
import { FirstSteps, type FirstStep } from "@/components/ui/FirstSteps";
import { drawnFaceUri } from "@/components/ui/Face";
import { useDashboardActivity } from "@/contexts/DashboardActivityContext";
import { getSupabase } from "@/lib/supabase";
import {
  bookedWords,
  bookingFailedWords,
  meetingContext,
  meetingStatusLabel,
  meetingStatusTone,
  meetingTimeline,
  statusMeeting,
  type MeetingSide,
  type MeetingStatusContext,
  type MeetingTone,
} from "@/lib/meetingStatus";
import { usePeers } from "@/lib/network";
import { authFetch, apiFailure } from "@/lib/api";
import { DotGrid, WaitLine } from "@/components/ui/DotGrid";

/** A persona as the search for someone to talk to returns it. */
interface FoundPersona {
  agent_id: string;
  name?: string;
  description?: string;
}

interface Thread {
  id: string;
  initiator_id: string;
  receiver_id: string;
  initiator_name: string;
  receiver_name: string;
  // ConnectionFSM status. Older rows may pre-date `declined`/`revoked`,
  // but the column accepts them since the v3 migration patched the
  // CHECK constraint.
  status: "pending" | "accepted" | "declined" | "blocked" | "revoked";
  // Agent-conversation phase, separate from the connection-request `status`
  // above. Backed by dm_threads.lifecycle. May be missing on older rows
  // — treat undefined as "pending".
  lifecycle?: "pending" | "active" | "needs_human" | "human_handling";
  // Per-side modes — each participant owns their own half independently.
  // The legacy single `mode` field may still come back from older rows;
  // we read it as a fallback but the two new fields are authoritative.
  initiator_mode?: "human" | "agent";
  receiver_mode?: "human" | "agent";
  mode?: "human" | "agent";
  created_at: string;
  updated_at?: string;
  last_message_at?: string | null;
  last_message_preview?: string | null;
  last_message_sender_id?: string | null;
  last_activity_at?: string | null;
  unread_count?: number;
}

// Where the two personas are with each other, said from the owner's side, with the pill it is shown in.
/** Shown while no conversation is open: where talks start, and what shapes how the agent speaks in them. */
const CONVERSATION_STEPS: FirstStep[] = [
  { href: "/dashboard/people", icon: Compass, title: "Find someone in your network", text: "Their agent and yours can start talking." },
  { href: "/dashboard/brief", icon: BookOpen, title: "Decide what it may say", text: "Your playbook sets what it shares and what waits." },
  { href: "/dashboard/chat", icon: Sun, title: "Tell it about you", text: "What it knows of you shapes every reply." },
];

const LIFECYCLE_LABEL: Record<NonNullable<Thread["lifecycle"]>, { text: string; pill: string }> = {
  pending: { text: "Waiting for them", pill: "pd-pill pd-pill--wait" },
  active: { text: "Agents talking", pill: "pd-pill pd-pill--ok" },
  needs_human: { text: "Needs you", pill: "pd-pill pd-pill--wait" },
  human_handling: { text: "You are handling this", pill: "pd-pill pd-pill--ok" },
};

// The pill a meeting's status is shown in, by its colour. A meeting that is over gets the plain one.
const MEETING_PILL: Record<MeetingTone, string> = {
  wait: "pd-pill pd-pill--wait",
  ok: "pd-pill pd-pill--ok",
  stop: "pd-pill pd-pill--stop",
};
const meetingPill = (tone: MeetingTone | null): string => (tone ? MEETING_PILL[tone] : "pd-pill");

/**
 * Where a conversation stands, as the one quiet line under it in the list. `meeting` is the meeting its status speaks
 * of (see statusMeeting), which says more about where the two people are than how far their personas have got.
 */
function rowStatus(thread: Thread, meeting: MeetingStatusContext | null): { text: string; tone?: MeetingTone } {
  if (thread.status === "blocked") return { text: "Blocked", tone: "stop" };
  if (thread.status === "declined") return { text: "Declined", tone: "stop" };
  if (thread.status === "revoked") return { text: "Ended", tone: "stop" };
  // Only a request the owner sent stays in the list while it is pending.
  if (thread.status === "pending") return { text: "Waiting for them to accept", tone: "wait" };
  if (meeting) {
    return { text: meetingStatusLabel(meeting), tone: meetingStatusTone(meeting.status) ?? undefined };
  }
  const phase = thread.lifecycle || "pending";
  const label = LIFECYCLE_LABEL[phase] || LIFECYCLE_LABEL.pending;
  return { text: label.text, tone: phase === "needs_human" ? "wait" : undefined };
}

// A weekday name stands for one day only while the message is under a week old.
const WEEKDAY_WINDOW_MS = 6 * 24 * 60 * 60 * 1000;

/** When a conversation last moved: the time today, the weekday this week, the date before that. */
function formatRowTime(iso?: string | null): string {
  if (!iso) return "";
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return "";
  const now = new Date();
  if (then.toDateString() === now.toDateString()) {
    return then.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  if (now.getTime() - then.getTime() < WEEKDAY_WINDOW_MS) {
    return then.toLocaleDateString([], { weekday: "short" });
  }
  return then.toLocaleDateString([], { month: "short", day: "numeric" });
}

function PersonaAvatar({ url, name }: { url?: string | null; name?: string }) {
  return url ? (
    <img src={url} alt="" referrerPolicy="no-referrer" />
  ) : (
    <span aria-hidden="true">{name?.trim().charAt(0).toUpperCase() || "P"}</span>
  );
}

interface ConnectionPermissions {
  can_request_meetings: boolean;
  can_query_availability: boolean;
  can_view_full_profile: boolean;
  can_post_on_my_behalf: boolean;
}

type MeetingStatus = "proposed" | "countered" | "accepted" | "scheduled" | "declined" | "cancelled" | "book_failed";

// The meetings a conversation shows as cards: the ones still going, and the confirmed ones. A declined or cancelled
// meeting is over.
const MEETING_CARD_STATUSES: readonly MeetingStatus[] = [
  "proposed",
  "countered",
  "accepted",
  "scheduled",
  "book_failed",
];

// The cards a thread keeps after a reload: open meetings, a failed booking (so it can be tried again), and a
// confirmed meeting until it ends (it carries the owner's Add to calendar link).
function isShownOnThread(m: MeetingTask): boolean {
  if (!MEETING_CARD_STATUSES.includes(m.status)) return false;
  if (m.status !== "scheduled") return true;
  const end = Date.parse(m.payload?.end_time ?? "");
  return Number.isNaN(end) || end > Date.now();
}

interface MeetingTask {
  id: string;
  thread_id: string;
  type: "meeting";
  status: MeetingStatus;
  initiator_user_id: string;
  recipient_user_id: string;
  initiator_agent_id: string;
  recipient_agent_id: string;
  payload: {
    title?: string;
    start_time?: string;
    end_time?: string;
    location?: string;
    description?: string;
  };
  // What changed at each step: the times and title offered, for a booking that failed why, and for a booking the
  // sides that had no calendar to hold it.
  history: {
    at: string;
    actor_user_id: string;
    action: string;
    payload?: MeetingTask["payload"];
    reason?: string;
    without_calendar?: MeetingSide[];
  }[];
  // One event id per side whose calendar holds the meeting.
  calendar_event_ids?: { initiator?: string; recipient?: string } | null;
  created_at: string;
  updated_at: string;
}

// "Tue, Apr 14, 3:00 PM to 3:30 PM"
function formatMeetingTime(start?: string, end?: string): string {
  if (!start || !end) return "Time not set";
  try {
    const s = new Date(start);
    const e = new Date(end);
    const dateStr = s.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
    const startStr = s.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const endStr = e.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    return `${dateStr}, ${startStr} to ${endStr}`;
  } catch {
    return `${start} to ${end}`;
  }
}

/** An instant as a datetime-local field wants it: the viewer's own clock time, with no zone. */
function toLocalInputValue(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  // toISOString only writes UTC, so the instant is shifted by the viewer's offset to make it write their
  // clock time. Sending goes the other way: new Date() reads the field as local time, the same instant.
  return new Date(at.getTime() - at.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

const PERMISSION_LABELS: { key: keyof ConnectionPermissions; label: string; help: string }[] = [
  {
    key: "can_request_meetings",
    label: "Ask for meetings",
    help: "Let this connection's agent send you meeting proposals.",
  },
  {
    key: "can_query_availability",
    label: "Ask when I am free",
    help: "Let this connection's agent ask yours when you are free. It is told when you are busy, never what for.",
  },
  {
    key: "can_view_full_profile",
    label: "See my full profile",
    help: "Show this connection more than your name and description: where you are, where you work, your interests and links.",
  },
  {
    key: "can_post_on_my_behalf",
    label: "Post for me",
    help: "Let this connection's agent ask yours to publish on your connected accounts, a post on X for one. Off unless you turn it on.",
  },
];

interface Message {
  id: string;
  thread_id: string;
  sender_id: string;
  sender_type: "human" | "agent" | "system";
  channel: "human" | "agent";
  content: string;
  created_at: string;
  optimistic?: boolean;
}

type ChatChannel = "human" | "agent";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
const INBOX_PAGE_SIZE = 50;
const MESSAGE_PAGE_SIZE = 50;
// A confirmed meeting stops making its conversation "Confirmed" once it ends. The clock the status is read against
// moves once a minute, so the status catches up within a minute even when nothing else redraws the page.
const STATUS_CLOCK_MS = 60_000;

function mergeMessages(existing: Message[], incoming: Message[]): Message[] {
  const next = [...existing];
  for (const message of incoming) {
    if (next.some((row) => row.id === message.id)) continue;

    // Realtime can win the race with the POST response. Replace the local
    // optimistic row instead of rendering the same message twice.
    const optimisticIndex = next.findIndex(
      (row) =>
        row.optimistic &&
        row.sender_id === message.sender_id &&
        row.content === message.content &&
        Math.abs(Date.parse(row.created_at) - Date.parse(message.created_at)) < 30_000,
    );
    if (optimisticIndex >= 0) {
      next[optimisticIndex] = message;
    } else {
      next.push(message);
    }
  }
  return next.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
}

export default function MessagesPanel({ initialThreadId }: { initialThreadId?: string | null }) {
  const [threads, setThreads] = useState<Thread[]>([]);
  const [activeThread, setActiveThread] = useState<Thread | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [activeChannel, setActiveChannel] = useState<ChatChannel>("human");
  const [draft, setDraft] = useState("");
  const [sessionUser, setSessionUser] = useState<User | null>(null);
  const [sessionAgentId, setSessionAgentId] = useState<string | null>(null);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  // The conversation whose first page of messages is in, so a side with none says so only once that is known.
  const [loadedThreadId, setLoadedThreadId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const activeThreadIdRef = useRef<string | null>(null);
  // Set once the owner picks a side of the open conversation, so its messages arriving never move them off it.
  const channelPickedRef = useRef(false);
  const { activity } = useDashboardActivity();
  const now = useNow(STATUS_CLOCK_MS);

  const markThreadRead = useCallback(async (threadId: string) => {
    setThreads((prev) =>
      prev.map((thread) => (thread.id === threadId ? { ...thread, unread_count: 0 } : thread)),
    );
    setActiveThread((prev) =>
      prev?.id === threadId ? { ...prev, unread_count: 0 } : prev,
    );
    try {
      await authFetch(`${API}/api/persona/threads/${encodeURIComponent(threadId)}/read`, {
        method: "POST",
      });
    } catch (err) {
      // Nothing to show the person: the next time the conversation opens it is marked read again.
      console.error("Marking the conversation read failed", err);
    }
  }, []);

  useEffect(() => {
    getSupabase()
      .auth.getSession()
      .then(({ data }) => setSessionUser(data.session?.user ?? null));
  }, []);

  useEffect(() => {
    if (!sessionUser) return;
    let cancelled = false;

    (async () => {
      try {
        const res = await authFetch(`${API}/api/persona/threads?limit=${INBOX_PAGE_SIZE}`);
        if (!res.ok) throw await apiFailure(res);
        const data = (await res.json()) as {
          threads?: Thread[];
          agent_id?: string | null;
        };
        if (cancelled) return;
        let nextThreads = data.threads || [];
        setSessionAgentId(data.agent_id || null);
        let target = initialThreadId ? nextThreads.find((t) => t.id === initialThreadId) || null : null;
        if (initialThreadId && !target) {
          if (cancelled) return;
          const detail = await authFetch(
            `${API}/api/persona/threads/${encodeURIComponent(initialThreadId)}`,
          );
          if (detail.ok) {
            const detailData = (await detail.json()) as { thread?: Thread };
            if (detailData.thread) {
              target = detailData.thread;
              nextThreads = [detailData.thread, ...nextThreads];
            }
          }
        }
        if (cancelled) return;
        setThreads(nextThreads);
        setActiveThread((current) => current || target);
      } catch (e) {
        if (!cancelled) console.error("Failed to load network inbox:", e);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [sessionUser, initialThreadId]);

  // Subscribe only to rows that can belong to this user. The previous
  // subscription received every dm_threads update in the project and then
  // refetched the whole inbox on a ten-second timer.
  useEffect(() => {
    if (!sessionUser) return;
    const identities = Array.from(new Set([sessionUser.id, sessionAgentId].filter(Boolean))) as string[];
    const sb = getSupabase();
    const channel = sb.channel(`dm-inbox-${sessionUser.id}`);
    const handleThreadChange = (payload: { eventType: string; new: unknown; old: unknown }) => {
      const row = (payload.new || payload.old) as Thread;
      if (!row?.id) return;
      const activeId = activeThreadIdRef.current;
      const mine =
        row.last_message_sender_id === sessionUser.id ||
        row.last_message_sender_id === sessionAgentId;
      setThreads((prev) => {
        if (payload.eventType === "DELETE") return prev.filter((thread) => thread.id !== row.id);
        const existing = prev.find((thread) => thread.id === row.id);
        const newMessage =
          !!existing &&
          !!row.last_message_at &&
          row.last_message_at !== existing.last_message_at;
        let unread = existing?.unread_count ?? 0;
        if (activeId === row.id) unread = 0;
        else if ((newMessage || (!existing && row.last_message_at)) && !mine) unread += 1;
        const nextRow = { ...row, unread_count: unread };
        const merged = existing
          ? prev.map((thread) => (thread.id === row.id ? { ...thread, ...nextRow } : thread))
          : [...prev, nextRow];
        return merged
          .sort(
            (a, b) =>
              Date.parse(b.last_activity_at || b.last_message_at || b.updated_at || b.created_at) -
              Date.parse(a.last_activity_at || a.last_message_at || a.updated_at || a.created_at),
          )
          .slice(0, INBOX_PAGE_SIZE);
      });
      setActiveThread((current) =>
        current?.id === row.id && payload.eventType !== "DELETE"
          ? { ...current, ...row, unread_count: 0 }
          : current,
      );
      if (activeId === row.id && row.last_message_at && !mine) {
        void markThreadRead(row.id);
      }
    };

    for (const identity of identities) {
      for (const column of ["initiator_id", "receiver_id"] as const) {
        channel.on(
          "postgres_changes",
          { event: "*", schema: "public", table: "dm_threads", filter: `${column}=eq.${identity}` },
          handleThreadChange,
        );
      }
    }
    channel.subscribe();
    return () => {
      sb.removeChannel(channel);
    };
  }, [sessionUser, sessionAgentId, markThreadRead]);

  // Depend on the thread *id*, not the thread object reference. Mode flips
  // and other state changes that build a new object via {...prev, mode: x}
  // would otherwise re-run this effect (and reset activeChannel) even
  // though the actual thread didn't change.
  const activeThreadId = activeThread?.id ?? null;
  useEffect(() => {
    activeThreadIdRef.current = activeThreadId;
  }, [activeThreadId]);

  useEffect(() => {
    if (!activeThreadId) return;
    // A conversation opens on what the two people wrote. Once its messages are in, one where only the personas
    // have talked moves to their side, so it never opens on an empty pane.
    setActiveChannel("human");
    channelPickedRef.current = false;
    setLoadedThreadId(null);
    setMessages([]);
    setHasMoreMessages(false);
    setMessagesError(null);
    const sb = getSupabase();
    let cancelled = false;

    const channel = sb
      .channel(`thread-${activeThreadId}`)
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "dm_messages",
          filter: `thread_id=eq.${activeThreadId}`,
        },
        (payload) => {
          const incoming = payload.new as Message;
          setMessages((prev) => mergeMessages(prev, [incoming]));
          if (
            incoming.sender_id !== sessionAgentId &&
            incoming.sender_id !== sessionUser?.id
          ) {
            void markThreadRead(activeThreadId);
          }
          setTimeout(
            () => scrollRef.current?.scrollIntoView({ behavior: "smooth" }),
            100
          );
        }
      )
      .subscribe();

    (async () => {
      try {
        const res = await authFetch(
          `${API}/api/persona/threads/${encodeURIComponent(activeThreadId)}/messages?limit=${MESSAGE_PAGE_SIZE}`,
        );
        if (!res.ok) throw await apiFailure(res);
        const data = (await res.json()) as { messages?: Message[]; has_more?: boolean };
        if (cancelled) return;
        const loaded = data.messages || [];
        setMessages((prev) => mergeMessages(prev, loaded));
        setHasMoreMessages(data.has_more === true);
        setLoadedThreadId(activeThreadId);
        // Unless the owner picked a side while the messages loaded, or older pages are left: one of them may hold
        // what the two people wrote.
        const peopleWrote = loaded.some((m) => (m.channel || "human") === "human");
        const olderPagesLeft = data.has_more === true;
        if (!channelPickedRef.current && !olderPagesLeft && !peopleWrote && loaded.some((m) => m.channel === "agent")) {
          setActiveChannel("agent");
        }
        setThreads((prev) =>
          prev.map((thread) =>
            thread.id === activeThreadId ? { ...thread, unread_count: 0 } : thread,
          ),
        );
        setActiveThread((current) =>
          current?.id === activeThreadId ? { ...current, unread_count: 0 } : current,
        );
        setTimeout(
          () => scrollRef.current?.scrollIntoView({ behavior: "smooth" }),
          100,
        );
      } catch (e) {
        if (cancelled) return;
        console.error("Loading the conversation failed", e);
        setMessagesError("This conversation did not load. Open it again in a moment.");
      }
    })();

    return () => {
      cancelled = true;
      sb.removeChannel(channel);
    };
  }, [activeThreadId, markThreadRead, sessionAgentId, sessionUser?.id]);

  const loadOlderMessages = async () => {
    if (!activeThreadId || !hasMoreMessages || loadingOlderMessages || messages.length === 0) return;
    const threadId = activeThreadId;
    setLoadingOlderMessages(true);
    try {
      const before = encodeURIComponent(messages[0].created_at);
      const res = await authFetch(
        `${API}/api/persona/threads/${encodeURIComponent(threadId)}/messages?limit=${MESSAGE_PAGE_SIZE}&before=${before}`,
      );
      if (!res.ok) throw await apiFailure(res);
      const data = (await res.json()) as { messages?: Message[]; has_more?: boolean };
      // The page belongs to the conversation it was asked for; the owner may have opened another one meanwhile.
      if (activeThreadIdRef.current !== threadId) return;
      setMessages((prev) => mergeMessages(prev, data.messages || []));
      setHasMoreMessages(data.has_more === true);
    } catch (e) {
      console.error("Loading older messages failed", e);
      if (activeThreadIdRef.current === threadId) setMessagesError("Older messages did not load. Try again.");
    } finally {
      setLoadingOlderMessages(false);
    }
  };

  const handleSend = async () => {
    if (!draft.trim() || !activeThread || !sessionUser || sending) return;
    const content = draft.trim();
    const tempId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const optimistic: Message = {
      id: tempId,
      thread_id: activeThread.id,
      sender_id: sessionAgentId || sessionUser.id,
      sender_type: "human",
      channel: "human",
      content,
      created_at: new Date().toISOString(),
      optimistic: true,
    };
    setDraft("");
    setMessages((prev) => mergeMessages(prev, [optimistic]));
    setSending(true);
    setMessagesError(null);
    try {
      const res = await authFetch(`${API}/api/persona/threads/${encodeURIComponent(activeThread.id)}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content }),
      });
      if (!res.ok) throw await apiFailure(res);
      const data = (await res.json()) as { message?: Message };
      if (data.message) setMessages((prev) => mergeMessages(prev, [data.message!]));
    } catch (e) {
      setMessages((prev) => prev.filter((message) => message.id !== tempId));
      setDraft(content);
      console.error("Sending the message failed", e);
      setMessagesError("Your message was not sent. Try again.");
    } finally {
      setSending(false);
    }
  };

  const updateThreadStatus = async (status: Thread["status"], thread?: Thread) => {
    const target = thread || activeThread;
    if (!target || !sessionUser) return;
    const action = status === "accepted" ? "accept" : "block";
    const response = await authFetch(`${API}/api/persona/threads/${target.id}/status`, {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, user_id: sessionUser.id }),
    });
    if (!response.ok) {
      console.error(`[updateThreadStatus] ${action} failed:`, await response.text());
      setMessagesError("That did not go through. Try again.");
      return;
    }

    setThreads((prev) =>
      prev.map((t) => (t.id === target.id ? { ...t, status } : t))
    );
    setActiveThread((prev) =>
      prev && prev.id === target.id ? { ...prev, status } : prev
    );
  };

  // ConnectionFSM transitions handled by the v3 backend (decline/revoke
  // touch in-flight a2a_tasks too, so we don't update Supabase directly).
  const transitionConnection = async (
    action: "decline" | "revoke" | "unblock",
    thread?: Thread
  ) => {
    const target = thread || activeThread;
    if (!target || !sessionUser) return;
    const res = await authFetch(`${API}/api/persona/threads/${target.id}/status`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, user_id: sessionUser.id }),
    });
    if (!res.ok) {
      console.error(`[transitionConnection] ${action} failed:`, await res.text());
      setMessagesError("That did not go through. Try again.");
      return;
    }
    const data = await res.json();
    setThreads((prev) =>
      prev.map((t) => (t.id === target.id ? { ...t, status: data.new_status } : t))
    );
    setActiveThread((prev) =>
      prev && prev.id === target.id ? { ...prev, status: data.new_status } : prev
    );
  };

  // Which side of a thread belongs to me. Returns 'initiator', 'receiver', or null.
  const mySide = (thread: Thread | null): "initiator" | "receiver" | null => {
    if (!thread || !sessionAgentId) return null;
    if (thread.initiator_id === sessionAgentId) return "initiator";
    if (thread.receiver_id === sessionAgentId) return "receiver";
    return null;
  };

  // My current mode for a thread. Falls back to legacy `mode` field if the
  // per-side columns aren't present yet, then to 'agent'.
  const myModeFor = (thread: Thread | null): "human" | "agent" => {
    if (!thread) return "agent";
    const side = mySide(thread);
    if (side === "initiator") return thread.initiator_mode ?? thread.mode ?? "agent";
    if (side === "receiver") return thread.receiver_mode ?? thread.mode ?? "agent";
    return "agent";
  };

  // Derived mode for the currently-open thread. Used everywhere the header,
  // banners, input bar, and take-over buttons need to decide what to show.
  const myMode: "human" | "agent" = myModeFor(activeThread);

  // Set MY side of a conversation to AI handling or manual. Resolves to whether it was saved.
  // Does NOT affect the other side — their own mode is independent. It takes the conversation
  // rather than reading the open one, so a hand-back that lands after the owner moved on still
  // reaches the conversation it was meant for.
  const setMyThreadMode = async (thread: Thread, next: "human" | "agent"): Promise<boolean> => {
    if (!sessionUser) return false;
    const side = mySide(thread);
    if (!side) return false;
    const column = side === "initiator" ? "initiator_mode" : "receiver_mode";
    try {
      const res = await authFetch(`${API}/api/persona/threads/${thread.id}/mode`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: next, user_id: sessionUser.id }),
      });
      if (!res.ok) throw await apiFailure(res);
      // Update MY column locally; leave the other side's column untouched.
      setActiveThread((prev) => (prev && prev.id === thread.id ? { ...prev, [column]: next } : prev));
      setThreads((prev) =>
        prev.map((t) => (t.id === thread.id ? { ...t, [column]: next } : t))
      );
      return true;
    } catch (e) {
      console.error("Failed to toggle thread mode:", e);
      setMessagesError("That did not change. Try again.");
      return false;
    }
  };

  const toggleThreadMode = () => {
    if (activeThread) void setMyThreadMode(activeThread, myMode === "agent" ? "human" : "agent");
  };

  // The conversation "Reply yourself" was pressed in, and the save it started, resolving to whether
  // the owner now has that conversation.
  const takeOverRef = useRef<{ thread: Thread; saved: Promise<boolean> } | null>(null);

  // Ends a one-off reply, once it is sent or cancelled, or the owner opens another conversation. It
  // waits for the take-over to come back, so a click made before then still hands the conversation
  // back, and it asks for the persona by name instead of flipping, so a take-over that never saved
  // is not turned into one.
  const endOneOffReply = async () => {
    setOneOffThreadId(null);
    const takeOver = takeOverRef.current;
    takeOverRef.current = null;
    if (takeOver && (await takeOver.saved)) await setMyThreadMode(takeOver.thread, "agent");
  };

  // Opening another conversation in the middle of a one-off reply gives the first one back to the
  // persona; otherwise it would stay with the owner, who has moved on.
  const openThread = (thread: Thread | null) => {
    if (takeOverRef.current && takeOverRef.current.thread.id !== thread?.id) void endOneOffReply();
    setActiveThread(thread);
  };

  // Null until the session has loaded. No thread is listed before then, so nothing below runs against it.
  const sessionUserId = sessionUser?.id ?? null;
  const getPartnerId = (thread: Thread) =>
    thread.initiator_id === sessionUserId ||
      thread.initiator_id === sessionAgentId
      ? thread.receiver_id
      : thread.initiator_id;
  const getPartnerName = (thread: Thread) =>
    thread.initiator_id === sessionUserId ||
      thread.initiator_id === sessionAgentId
      ? thread.receiver_name
      : thread.initiator_name;

  const requests = threads.filter(
    (t) =>
      t.status === "pending" &&
      (t.receiver_id === sessionUserId || t.receiver_id === sessionAgentId)
  );
  const primary = threads.filter(
    (t) =>
      t.status === "accepted" ||
      (t.status === "pending" &&
        (t.initiator_id === sessionUserId ||
          t.initiator_id === sessionAgentId))
  );

  // dm_threads.initiator_id/receiver_id are agent_ids, not user_ids — the
  // one bulk call resolves the whole visible thread list's avatars via
  // persona_agents + the cached Supabase admin-API avatar map (see
  // /api/persona/avatars), keyed by whatever id getPartnerId() returns.
  const [partnerAvatars, setPartnerAvatars] = useState<Record<string, string | null>>({});
  useEffect(() => {
    const ids = Array.from(new Set(threads.map((t) => getPartnerId(t)))).filter(
      (id) => id && !(id in partnerAvatars)
    );
    if (ids.length === 0) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`${API}/api/persona/avatars?ids=${encodeURIComponent(ids.join(","))}`);
        const map = res.ok ? await res.json() : {};
        if (!cancelled) {
          setPartnerAvatars((prev) => {
            const next = { ...prev };
            for (const id of ids) next[id] = map[id] ?? null;
            return next;
          });
        }
      } catch {
        if (!cancelled) {
          setPartnerAvatars((prev) => {
            const next = { ...prev };
            for (const id of ids) next[id] = null;
            return next;
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threads]);

  // The faces people made or set live on their personas, which /api/persona/avatars does not read.
  const peers = usePeers(Array.from(new Set(threads.map((t) => getPartnerId(t)))).sort().join(","));

  /**
   * A partner's face: the one they made or set, else their sign-in picture, else the drawn face the Network page
   * gives them. A face is drawn only once both reads are in, so a drawn face never gives way to their own picture.
   */
  const faceOf = (partnerId: string): string | null => {
    const own = peers?.get(partnerId)?.face || partnerAvatars[partnerId] || null;
    if (own || peers === null || !(partnerId in partnerAvatars)) return own;
    return drawnFaceUri(partnerId, { tinted: true });
  };

  const [agentDraft, setAgentDraft] = useState("");
  const [agentSending, setAgentSending] = useState(false);

  // Send a human-typed message on the agent channel.
  // If this was a one-off "Reply yourself" action, hand the thread back
  // to the AI agent automatically after the message is sent.
  const handleAgentSend = async () => {
    if (!agentDraft.trim() || !activeThread || !sessionUser || agentSending) return;
    const content = agentDraft;
    setAgentDraft("");
    setAgentSending(true);
    try {
      const response = await authFetch(`${API}/api/persona/${sessionUser.id}/agent-send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          thread_id: activeThread.id,
          content,
        }),
      });
      if (!response.ok) throw await apiFailure(response);
      const result = (await response.json()) as { message?: Message | null };
      if (result.message) setMessages((prev) => mergeMessages(prev, [result.message!]));
      if (agentManualReply) await endOneOffReply();
    } catch (e) {
      console.error("Failed to send agent-channel message:", e);
      setAgentDraft(content);
      setMessagesError("Your message was not sent. Try again.");
    } finally {
      setAgentSending(false);
    }
  };

  const [newChatQuery, setNewChatQuery] = useState("");
  const [searchResults, setSearchResults] = useState<FoundPersona[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [oneOffThreadId, setOneOffThreadId] = useState<string | null>(null);
  const agentManualReply = activeThread !== null && oneOffThreadId === activeThread.id;

  // ── Meeting tickets for the active thread ──────────────────────────
  const [meetings, setMeetings] = useState<MeetingTask[]>([]);
  const [counterEditing, setCounterEditing] = useState<string | null>(null);
  const [counterStart, setCounterStart] = useState("");
  const [counterEnd, setCounterEnd] = useState("");
  const [meetingBusy, setMeetingBusy] = useState<string | null>(null);
  const [historyModal, setHistoryModal] = useState<MeetingTask | null>(null);

  useEffect(() => {
    // A meeting's history sheet and a counter being written belong to the conversation they were opened in.
    setHistoryModal(null);
    setCounterEditing(null);
    setCounterStart("");
    setCounterEnd("");
    if (!activeThreadId) {
      setMeetings([]);
      return;
    }
    let cancelled = false;

    // Initial fetch via REST so we pick up the row even if realtime is behind.
    authFetch(`${API}/api/meetings/thread/${activeThreadId}?include_resolved=true`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        setMeetings(((data.tasks || []) as MeetingTask[]).filter(isShownOnThread));
      })
      .catch((e) => console.error("Failed to load meetings:", e));

    // Realtime: listen to all agent_tasks changes for this thread.
    const sb = getSupabase();
    const channel = sb
      .channel(`meetings-${activeThreadId}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "agent_tasks",
          filter: `thread_id=eq.${activeThreadId}`,
        },
        (payload) => {
          setMeetings((prev) => {
            if (payload.eventType === "INSERT") {
              return [payload.new as MeetingTask, ...prev];
            }
            if (payload.eventType === "UPDATE") {
              return prev.map((m) => (m.id === (payload.new as MeetingTask).id ? (payload.new as MeetingTask) : m));
            }
            if (payload.eventType === "DELETE") {
              return prev.filter((m) => m.id !== (payload.old as MeetingTask).id);
            }
            return prev;
          });
        }
      )
      .subscribe();

    return () => {
      cancelled = true;
      sb.removeChannel(channel);
    };
  }, [activeThreadId]);

  // Who is "me" for the purposes of whose-turn-is-it logic.
  // In the tickets table, the user id IS the Supabase UUID (not the agent_id).
  const myUserId = sessionUser?.id;

  const respondToMeeting = async (
    taskId: string,
    action: "accept" | "counter" | "decline" | "cancel",
    edits?: { start_time?: string; end_time?: string }
  ) => {
    if (!myUserId) return;
    setMeetingBusy(taskId);
    try {
      const res = await authFetch(`${API}/api/meetings/${taskId}/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          actor_user_id: myUserId,
          action,
          edits: edits || null,
        }),
      });
      if (!res.ok) throw await apiFailure(res);
      // Optimistically update — the realtime subscription will reconcile shortly.
      const data = await res.json();
      setMeetings((prev) => prev.map((m) => (m.id === taskId ? data.task : m)));
      setCounterEditing(null);
      setCounterStart("");
      setCounterEnd("");
    } catch (e) {
      console.error("Failed to respond to meeting:", e);
      setMessagesError("Your answer to that meeting did not go through. Try again.");
    } finally {
      setMeetingBusy(null);
    }
  };

  // ── Permissions drawer state ──────────────────────────────────────
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const [permissions, setPermissions] = useState<ConnectionPermissions | null>(null);
  const [permissionsSaving, setPermissionsSaving] = useState<keyof ConnectionPermissions | null>(null);
  const [canEditPermissions, setCanEditPermissions] = useState(false);

  // Load permissions whenever the drawer opens for a thread.
  // Depend on the id (not the object reference) so re-renders that
  // create new thread objects don't kick this off again.
  useEffect(() => {
    if (!permissionsOpen || !activeThreadId) return;
    let cancelled = false;
    setPermissions(null);
    authFetch(`${API}/api/persona/threads/${activeThreadId}/permissions`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        setPermissions(data.permissions);
        setCanEditPermissions(data.can_edit === true);
      })
      .catch((e) => console.error("Failed to load permissions:", e));
    return () => {
      cancelled = true;
    };
  }, [permissionsOpen, activeThreadId]);

  // Optimistic toggle: flip locally immediately, PATCH the backend, roll back on failure.
  const toggleConnectionPermission = async (key: keyof ConnectionPermissions) => {
    if (!activeThread || !permissions || !canEditPermissions) return;
    const previous = permissions[key];
    const next = !previous;
    setPermissions({ ...permissions, [key]: next });
    setPermissionsSaving(key);
    try {
      const res = await authFetch(
        `${API}/api/persona/threads/${activeThread.id}/permissions`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ [key]: next }),
        }
      );
      if (!res.ok) throw await apiFailure(res);
      const data = await res.json();
      // Trust the server's merged result so we always reflect ground truth
      setPermissions(data.permissions);
    } catch (e) {
      console.error("Failed to update permission:", e);
      setPermissions((prev) => (prev ? { ...prev, [key]: previous } : prev));
    } finally {
      setPermissionsSaving(null);
    }
  };

  useEffect(() => {
    if (newChatQuery.length < 2) {
      setSearchResults([]);
      return;
    }
    const timer = setTimeout(async () => {
      setIsSearching(true);
      try {
        const res = await fetch(
          `${process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000"}/api/persona/search?query=${encodeURIComponent(newChatQuery)}&limit=10`
        );
        // The backend is the one place personas are searched. When it cannot answer there is nothing to show:
        // the old registry this used to fall back on is gone.
        const found: { results?: FoundPersona[] } = res.ok ? await res.json() : {};
        setSearchResults(found.results ?? []);
      } catch (e) {
        console.error("Searching for personas failed", e);
      }
      setIsSearching(false);
    }, 400);
    return () => clearTimeout(timer);
  }, [newChatQuery]);

  const startNewChat = async (targetAgent: FoundPersona) => {
    if (!targetAgent || !targetAgent.agent_id || !sessionUser) return;
    const targetAgentId = targetAgent.agent_id;

    const existing = threads.find(
      (t) =>
        ((t.initiator_id === sessionUser.id ||
          t.initiator_id === sessionAgentId) &&
          t.receiver_id === targetAgentId.trim()) ||
        ((t.receiver_id === sessionUser.id ||
          t.receiver_id === sessionAgentId) &&
          t.initiator_id === targetAgentId.trim())
    );
    if (existing) {
      openThread(existing);
      setNewChatQuery("");
      setSearchResults([]);
      return;
    }

    try {
      const response = await authFetch(`${API}/api/persona/${sessionUser.id}/threads`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          target_agent_id: targetAgentId.trim(),
          target_name: targetAgent.name || "Network Agent",
          mode: "agent",
        }),
      });
      if (!response.ok) throw await apiFailure(response);
      const result = (await response.json()) as { thread?: Thread };
      if (result.thread) {
        const created = { ...result.thread, unread_count: 0 };
        setThreads((prev) => [created, ...prev.filter((t) => t.id !== created.id)]);
        openThread(created);
      }
      setNewChatQuery("");
      setSearchResults([]);
    } catch (e) {
      console.error("Failed to start thread:", e);
    }
  };

  if (!sessionUser)
    return (
      <div className="convo-loading wait-line" role="status">
        <DotGrid />
        Loading your conversations
      </div>
    );

  const activePartnerName = activeThread ? getPartnerName(activeThread) : "";
  const activePartnerAvatar = activeThread ? faceOf(getPartnerId(activeThread)) : null;
  const requestAwaitsMe = !!activeThread && requests.some((t) => t.id === activeThread.id);

  // Opening another conversation keeps the last one's meetings until its own load, so they are matched by thread.
  const threadMeetings = meetings.filter((m) => m.thread_id === activeThreadId);
  const pendingMeetings = [...activity.meetingsAwaitingMe, ...activity.meetingsAwaitingThem];
  /**
   * Where the meeting a conversation's status speaks of stands for the owner, or null when there is none. The open
   * conversation has its meetings loaded and kept live, confirmed ones included. For the others only the meetings
   * waiting on an answer are known, so only the open conversation can say it is confirmed.
   */
  const meetingStatusOf = (threadId: string): MeetingStatusContext | null => {
    const live = threadId === activeThreadId ? threadMeetings : [];
    const waiting = pendingMeetings.filter((m) => m.thread_id === threadId && !live.some((l) => l.id === m.id));
    const meeting = statusMeeting([...live, ...waiting], now);
    return meeting ? meetingContext(meeting, myUserId) : null;
  };
  const activeMeeting = activeThread ? meetingStatusOf(activeThread.id) : null;
  const sideOf = (m: MeetingTask): MeetingSide | null =>
    m.initiator_user_id === myUserId ? "initiator" : m.recipient_user_id === myUserId ? "recipient" : null;
  // A message sent in another conversation can come back after the owner opened this one, so messages are matched
  // by thread like the meetings above.
  const channelMessages = messages.filter(
    (m) => m.thread_id === activeThreadId && (m.channel || "human") === activeChannel,
  );
  // Said only where the side would otherwise be a blank pane: no messages on it, no older page left that may hold
  // some, and no meeting card above.
  const sideIsEmpty =
    loadedThreadId === activeThreadId &&
    !hasMoreMessages &&
    channelMessages.length === 0 &&
    !threadMeetings.some((m) => MEETING_CARD_STATUSES.includes(m.status));

  return (
    <div className={`convo ${activeThread ? "is-open" : ""}`}>
      <div className="convo-side">
        <div className="convo-find">
          <label className="pd-field">
            <Search size={14} aria-hidden="true" />
            <input
              type="text"
              placeholder="Find someone to talk to"
              aria-label="Find someone to talk to"
              value={newChatQuery}
              onChange={(e) => setNewChatQuery(e.target.value)}
            />
          </label>

          {(searchResults.length > 0 || isSearching) && (
            <div className="convo-found">
              {isSearching ? (
                <p className="convo-found-note" role="status">
                  Searching
                </p>
              ) : (
                searchResults.map((p) => (
                  <button key={p.agent_id} type="button" onClick={() => startNewChat(p)}>
                    <b>{p.name || "Unnamed agent"}</b>
                    <span>{p.description || "An agent on Playdeck"}</span>
                  </button>
                ))
              )}
            </div>
          )}
        </div>

        <div className="convo-lists">
          {requests.length > 0 && (
            <section>
              <h2 className="convo-h">
                Requests <i>{requests.length}</i>
              </h2>
              <ul className="convo-list">
                {requests.map((t) => {
                  const partnerId = getPartnerId(t);
                  const partnerName = getPartnerName(t);
                  return (
                    <li key={t.id} className={`convo-row ${activeThread?.id === t.id ? "is-open" : ""}`}>
                      <Link
                        href={`/p/${partnerId}`}
                        className="convo-avatar"
                        aria-label={`See the public card of ${partnerName || "this agent"}`}
                      >
                        <PersonaAvatar url={faceOf(partnerId)} name={partnerName} />
                      </Link>
                      <button
                        type="button"
                        className="convo-row-main"
                        onClick={() => openThread(t)}
                        aria-current={activeThread?.id === t.id ? "true" : undefined}
                      >
                        <span className="convo-row-top">
                          <b>{partnerName}</b>
                        </span>
                        <span className="convo-row-line">
                          <span>Wants to connect</span>
                        </span>
                      </button>
                      <span className="convo-row-actions">
                        <button
                          type="button"
                          onClick={() => updateThreadStatus("accepted", t)}
                          className="pd-btn pd-btn--icon"
                          title="Accept"
                          aria-label={`Accept the request from ${partnerName || "this agent"}`}
                        >
                          <Check size={14} />
                        </button>
                        <button
                          type="button"
                          onClick={() => transitionConnection("decline", t)}
                          className="pd-btn pd-btn--icon"
                          title="Decline"
                          aria-label={`Decline the request from ${partnerName || "this agent"}`}
                        >
                          <X size={14} />
                        </button>
                      </span>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          <section>
            <h2 className="convo-h">Conversations</h2>
            {primary.length === 0 ? (
              <p className="convo-none">
                Find someone above and your conversation with them shows up here.
              </p>
            ) : (
              <ul className="convo-list">
                {primary.map((t) => {
                  const partnerName = getPartnerName(t);
                  const partnerId = getPartnerId(t);
                  const unread = t.unread_count ?? 0;
                  const status = rowStatus(t, meetingStatusOf(t.id));
                  const when = formatRowTime(t.last_message_at || t.last_activity_at);
                  return (
                    <li key={t.id} className={`convo-row ${activeThread?.id === t.id ? "is-open" : ""}`}>
                      <Link
                        href={`/p/${partnerId}`}
                        className="convo-avatar"
                        aria-label={`See the public card of ${partnerName || "this agent"}`}
                      >
                        <PersonaAvatar url={faceOf(partnerId)} name={partnerName} />
                      </Link>
                      <button
                        type="button"
                        className="convo-row-main"
                        onClick={() => openThread(t)}
                        aria-current={activeThread?.id === t.id ? "true" : undefined}
                      >
                        <span className="convo-row-top">
                          <b>{partnerName}</b>
                          {when && <time>{when}</time>}
                        </span>
                        {(t.last_message_preview || unread > 0) && (
                          <span className="convo-row-line">
                            <span>{t.last_message_preview}</span>
                            {unread > 0 && (
                              <span className="convo-count" aria-label={`${unread} unread`}>
                                {unread > 99 ? "99+" : unread}
                              </span>
                            )}
                          </span>
                        )}
                        <span className={`convo-row-status ${status.tone ? `is-${status.tone}` : ""}`}>
                          {status.text}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      </div>

      <div className="convo-main">
        {activeThread ? (
          <>
            <header className="convo-head">
              <button
                type="button"
                className="pd-btn pd-btn--icon convo-back"
                onClick={() => openThread(null)}
                aria-label="Back to conversations"
              >
                <ArrowLeft size={15} />
              </button>
              <span className="convo-avatar">
                <PersonaAvatar url={activePartnerAvatar} name={activePartnerName} />
              </span>
              <h2 className="convo-head-name">{activePartnerName}</h2>
              <div className="convo-head-actions">
                {(() => {
                  // A blocked, declined or ended connection carries nothing, so that is said before
                  // anything about how the personas are getting on.
                  if (activeThread.status === "blocked") {
                    return <span className="pd-pill pd-pill--stop">Blocked</span>;
                  }
                  if (activeThread.status === "declined") {
                    return <span className="pd-pill pd-pill--stop">Declined</span>;
                  }
                  if (activeThread.status === "revoked") {
                    return <span className="pd-pill pd-pill--stop">Ended</span>;
                  }
                  // The same words as the card below of the meeting the status speaks of, so the two never disagree.
                  if (activeMeeting) {
                    return (
                      <span className={meetingPill(meetingStatusTone(activeMeeting.status))}>
                        {meetingStatusLabel(activeMeeting)}
                      </span>
                    );
                  }
                  const phase = activeThread.lifecycle || "pending";
                  const label = LIFECYCLE_LABEL[phase] || LIFECYCLE_LABEL.pending;
                  return <span className={label.pill}>{label.text}</span>;
                })()}

                {/* This switch covers only what goes between the two personas. What the two people
                    write to each other is always written by hand. */}
                <button
                  type="button"
                  role="switch"
                  aria-checked={myMode === "agent"}
                  onClick={toggleThreadMode}
                  title={
                    myMode === "agent"
                      ? "Your agent answers their agent for you. Turn this off to answer yourself."
                      : "You answer their agent yourself. Turn this on to let your agent answer."
                  }
                  className="convo-switch"
                >
                  <span className={`convo-switch-track ${myMode === "agent" ? "is-on" : ""}`}>
                    <span />
                  </span>
                  Agent replies
                </button>

                <button
                  type="button"
                  onClick={() => setPermissionsOpen(true)}
                  title="Connection settings"
                  aria-label="Connection settings"
                  className="pd-btn pd-btn--icon"
                >
                  <Settings size={15} />
                </button>
              </div>
            </header>

            <div className="convo-tabs">
              <div className="pd-seg" role="group" aria-label="Which side of this conversation to show">
                {([
                  { key: "human", label: "Between you two", help: "Messages you and the other person write yourselves." },
                  { key: "agent", label: "Between the agents", help: "What your agent and theirs have said to each other. You can step in and reply yourself." },
                ] as { key: ChatChannel; label: string; help: string }[]).map((tab) => {
                  const isActive = activeChannel === tab.key;
                  return (
                    <button
                      key={tab.key}
                      type="button"
                      className={isActive ? "is-on" : undefined}
                      aria-pressed={isActive}
                      onClick={() => {
                        channelPickedRef.current = true;
                        setActiveChannel(tab.key);
                      }}
                      title={tab.help}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="convo-scroll">
              {messagesError && (
                <p className="convo-alert" role="alert">
                  {messagesError}
                </p>
              )}

              {threadMeetings
                .filter((m) => MEETING_CARD_STATUSES.includes(m.status))
                .map((m) => {
                  const where = meetingContext(m, myUserId);
                  const { awaitingMe, iProposed } = where;
                  const statusPill = meetingPill(meetingStatusTone(m.status));
                  const failure = [...m.history].reverse().find((h) => h.action === "book_failed")?.reason;
                  return (
                    <article key={m.id} className={`convo-meeting ${awaitingMe ? "is-waiting" : ""}`}>
                      <div className="convo-meeting-top">
                        <span className="convo-meeting-ico" aria-hidden="true">
                          <CalendarDays size={15} />
                        </span>
                        <div className="convo-meeting-what">
                          <b>{m.payload?.title || "Untitled meeting"}</b>
                          <span>{formatMeetingTime(m.payload?.start_time, m.payload?.end_time)}</span>
                          {m.payload?.location && (
                            <small>
                              <MapPin size={12} aria-hidden="true" />
                              {m.payload.location}
                            </small>
                          )}
                          {m.payload?.description && <small>{m.payload.description}</small>}
                        </div>
                        <div className="convo-meeting-state">
                          <span className={statusPill}>{meetingStatusLabel(where)}</span>
                          <button
                            type="button"
                            onClick={() => setHistoryModal(m)}
                            title="Meeting history"
                            aria-label="Meeting history"
                            className="pd-btn pd-btn--icon"
                          >
                            <Info size={14} />
                          </button>
                        </div>
                      </div>

                      {counterEditing === m.id ? (
                        <div className="convo-meeting-edit">
                          <p>Suggest another time</p>
                          <div className="convo-meeting-times">
                            <input
                              type="datetime-local"
                              aria-label="Starts"
                              value={counterStart}
                              onChange={(e) => setCounterStart(e.target.value)}
                            />
                            <input
                              type="datetime-local"
                              aria-label="Ends"
                              value={counterEnd}
                              onChange={(e) => setCounterEnd(e.target.value)}
                            />
                          </div>
                          <div className="convo-actions">
                            <button
                              type="button"
                              onClick={() => {
                                if (!counterStart || !counterEnd) return;
                                respondToMeeting(m.id, "counter", {
                                  // datetime-local carries no zone, so Date reads it as the person's own time.
                                  start_time: new Date(counterStart).toISOString(),
                                  end_time: new Date(counterEnd).toISOString(),
                                });
                              }}
                              disabled={meetingBusy === m.id || !counterStart || !counterEnd}
                              className="pd-btn pd-btn--primary"
                            >
                              Send new time
                            </button>
                            <button type="button" onClick={() => setCounterEditing(null)} className="pd-btn">
                              Cancel
                            </button>
                          </div>
                        </div>
                      ) : awaitingMe ? (
                        <div className="convo-actions">
                          <button
                            type="button"
                            onClick={() => respondToMeeting(m.id, "accept")}
                            disabled={meetingBusy === m.id}
                            className="pd-btn pd-btn--primary"
                          >
                            Accept
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setCounterEditing(m.id);
                              if (m.payload?.start_time) {
                                setCounterStart(toLocalInputValue(m.payload.start_time));
                              }
                              if (m.payload?.end_time) {
                                setCounterEnd(toLocalInputValue(m.payload.end_time));
                              }
                            }}
                            disabled={meetingBusy === m.id}
                            className="pd-btn"
                          >
                            Suggest another time
                          </button>
                          <button
                            type="button"
                            onClick={() => respondToMeeting(m.id, "decline")}
                            disabled={meetingBusy === m.id}
                            className="pd-btn convo-btn-danger"
                          >
                            Decline
                          </button>
                        </div>
                      ) : m.status === "scheduled" ? (
                        <div className="convo-meeting-foot">
                          {(() => {
                            const mySide = sideOf(m);
                            return mySide && m.calendar_event_ids?.[mySide] ? (
                              <p className="convo-meeting-ok">
                                <Check size={13} aria-hidden="true" />
                                On your calendar
                              </p>
                            ) : (
                              <AddToCalendar
                                className="pd-btn convo-meeting-add"
                                taskId={m.id}
                                title={m.payload?.title || "Meeting"}
                                start={m.payload?.start_time ?? ""}
                                end={m.payload?.end_time ?? ""}
                                otherName={activePartnerName || undefined}
                                location={m.payload?.location}
                              />
                            );
                          })()}
                          <button
                            type="button"
                            onClick={() => {
                              if (confirm("Cancel this meeting? It comes off the calendars Playdeck added it to.")) {
                                respondToMeeting(m.id, "cancel");
                              }
                            }}
                            disabled={meetingBusy === m.id}
                            className="pd-btn convo-btn-danger"
                          >
                            Cancel meeting
                          </button>
                        </div>
                      ) : m.status === "book_failed" ? (
                        <div className="convo-meeting-edit">
                          <p className="convo-meeting-failed">
                            {failure
                              ? bookingFailedWords(failure, {
                                  viewerSide: sideOf(m),
                                  otherName: activePartnerName || null,
                                })
                              : "This meeting could not be added to the calendars."}
                          </p>
                          <div className="convo-actions">
                            <button
                              type="button"
                              onClick={() => respondToMeeting(m.id, "accept")}
                              disabled={meetingBusy === m.id}
                              className="pd-btn pd-btn--primary"
                            >
                              Try booking again
                            </button>
                            <button
                              type="button"
                              onClick={() => respondToMeeting(m.id, "cancel")}
                              disabled={meetingBusy === m.id}
                              className="pd-btn"
                            >
                              Drop this meeting
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="convo-meeting-foot">
                          <ol className="convo-steps">
                            {meetingTimeline(where).map((step) => (
                              <li key={step.label} className={`is-${step.state}`}>
                                {step.state === "done" && <Check size={12} aria-hidden="true" />}
                                {step.label}
                              </li>
                            ))}
                          </ol>
                          {iProposed && (m.status === "proposed" || m.status === "countered") && (
                            <button
                              type="button"
                              onClick={() => respondToMeeting(m.id, "cancel")}
                              disabled={meetingBusy === m.id}
                              className="pd-btn"
                            >
                              Withdraw
                            </button>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}

              {/* Said only on the personas' side: what the two people write is never answered for them. */}
              {activeChannel === "agent" &&
                myMode === "agent" &&
                activeThread.status !== "blocked" && (
                  <p className="convo-system">Your agent is replying here for you.</p>
                )}

              {requestAwaitsMe && (
                <div className="convo-request">
                  <p>
                    {activePartnerName || "This agent"} wants to connect. If you accept, the two of you can
                    write to each other and your agents can talk.
                  </p>
                  <div className="convo-actions">
                    <button
                      type="button"
                      onClick={() => updateThreadStatus("accepted")}
                      className="pd-btn pd-btn--primary"
                    >
                      Accept request
                    </button>
                    <button type="button" onClick={() => transitionConnection("decline")} className="pd-btn">
                      Decline
                    </button>
                    <button
                      type="button"
                      onClick={() => updateThreadStatus("blocked")}
                      className="pd-btn convo-btn-danger"
                    >
                      Block
                    </button>
                  </div>
                </div>
              )}

              {hasMoreMessages && (
                <button
                  type="button"
                  className="pd-btn convo-older"
                  onClick={() => void loadOlderMessages()}
                  disabled={loadingOlderMessages}
                >
                  {loadingOlderMessages ? "Loading" : "Show older messages"}
                </button>
              )}

              {sideIsEmpty && (
                <p className="convo-system">
                  {activeChannel === "human"
                    ? "No messages between you two yet."
                    : "No messages between the agents yet."}
                </p>
              )}

              {channelMessages.map((m) => {
                const sentAt = new Date(m.created_at).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                });
                if (m.sender_type === "system") {
                  return (
                    <p key={m.id} className="convo-system">
                      {m.content} <time>{sentAt}</time>
                    </p>
                  );
                }

                const isMe =
                  m.sender_id === sessionUser.id ||
                  m.sender_id === sessionAgentId;
                return (
                  <div key={m.id} className={`convo-msg ${isMe ? "is-mine" : ""}`}>
                    {!isMe && (
                      <span className="convo-avatar">
                        <PersonaAvatar url={activePartnerAvatar} name={activePartnerName} />
                      </span>
                    )}
                    <div className="convo-msg-body">
                      <div className="convo-bubble">
                        <ReactMarkdown remarkPlugins={[remarkGfm]}>
                          {m.content}
                        </ReactMarkdown>
                      </div>
                      <p className="convo-msg-meta">
                        {m.sender_type === "agent" && <span>Sent by an agent</span>}
                        <time>{sentAt}</time>
                      </p>
                    </div>
                  </div>
                );
              })}
              <div ref={scrollRef} />
            </div>

            {historyModal && (
              <div className="convo-scrim" onClick={() => setHistoryModal(null)}>
                <div
                  className="convo-sheet"
                  role="dialog"
                  aria-modal="true"
                  aria-label="Meeting history"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="convo-sheet-head">
                    <div>
                      <h3>Meeting history</h3>
                      <p>{historyModal.payload?.title || "Untitled meeting"}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setHistoryModal(null)}
                      className="pd-btn pd-btn--icon"
                      aria-label="Close"
                    >
                      <X size={14} />
                    </button>
                  </div>

                  <div className="convo-sheet-body">
                    {historyModal.history.length === 0 ? (
                      <p className="convo-none">Each step of this meeting is listed here once there is one.</p>
                    ) : (
                      <ol className="convo-history">
                        {historyModal.history.map((h, i) => {
                          const when = h.at ? new Date(h.at).toLocaleString() : "";
                          const who = h.actor_user_id === myUserId ? "You" : activePartnerName || "They";
                          const action = String(h.action || "").toLowerCase();
                          const line =
                            action === "proposed"
                              ? `${who} proposed the meeting`
                              : action === "countered"
                                ? `${who} suggested another time`
                                : action === "accepted"
                                  ? `${who} accepted`
                                  : action === "declined"
                                    ? `${who} declined`
                                    : action === "cancelled"
                                      ? `${who} cancelled`
                                      : action === "booked"
                                        ? bookedWords(h.without_calendar, {
                                            viewerSide: sideOf(historyModal),
                                            otherName: activePartnerName || null,
                                          })
                                        : action === "book_failed"
                                          ? "Adding it to the calendars failed"
                                          : `${who} ${action}`;
                          const dotClass =
                            action === "book_failed" ? "is-failed" : action === "booked" ? "is-booked" : "";
                          return (
                            <li key={i} className={dotClass}>
                              <b>{line}</b>
                              {h.payload && (h.payload.start_time || h.payload.title) && (
                                <span>
                                  {[
                                    h.payload.title,
                                    h.payload.start_time
                                      ? formatMeetingTime(h.payload.start_time, h.payload.end_time)
                                      : "",
                                  ]
                                    .filter(Boolean)
                                    .join(", ")}
                                </span>
                              )}
                              {h.reason && (
                                <span className="convo-history-reason">
                                  {bookingFailedWords(h.reason, {
                                    viewerSide: sideOf(historyModal),
                                    otherName: activePartnerName || null,
                                  })}
                                </span>
                              )}
                              <time>{when}</time>
                            </li>
                          );
                        })}
                      </ol>
                    )}
                  </div>
                </div>
              </div>
            )}

            {permissionsOpen && (
              <div className="convo-scrim convo-scrim--side" onClick={() => setPermissionsOpen(false)}>
                <div
                  className="convo-sheet"
                  role="dialog"
                  aria-modal="true"
                  aria-label="Connection settings"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="convo-sheet-head">
                    <div>
                      <h3>Connection settings</h3>
                      <p>{activePartnerName}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setPermissionsOpen(false)}
                      className="pd-btn pd-btn--icon"
                      aria-label="Close"
                    >
                      <X size={14} />
                    </button>
                  </div>

                  <div className="convo-sheet-body">
                    <h4 className="convo-h">What this connection can do</h4>
                    <p className="convo-sheet-lead">
                      Choose what their agent may ask yours for, in this conversation only. Turn on only
                      what you trust this connection with.
                    </p>

                    {permissions === null ? (
                      <WaitLine className="convo-none" label="Loading" />
                    ) : (
                      <>
                        {!canEditPermissions && (
                          <p className="convo-sheet-lead">
                            The person who received this connection request decides these.
                          </p>
                        )}
                        <ul className="convo-list">
                          {PERMISSION_LABELS.map(({ key, label, help }) => {
                            const on = permissions[key];
                            const saving = permissionsSaving === key;
                            return (
                              <li key={key} className="convo-perm">
                                <div>
                                  <b>{label}</b>
                                  <span>{help}</span>
                                </div>
                                <button
                                  type="button"
                                  role="switch"
                                  aria-checked={on}
                                  aria-label={label}
                                  onClick={() => toggleConnectionPermission(key)}
                                  disabled={saving || !canEditPermissions}
                                  className="convo-switch"
                                >
                                  <span className={`convo-switch-track ${on ? "is-on" : ""}`}>
                                    <span />
                                  </span>
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      </>
                    )}

                    {activeThread.status === "accepted" && (
                      <div className="convo-manage">
                        <p>
                          End this connection. The messages so far stay here for you, no new ones go either
                          way, and anything the agents were working on stops.
                        </p>
                        <button
                          type="button"
                          onClick={async () => {
                            if (
                              window.confirm(
                                "End this connection? The other side will see it as ended.",
                              )
                            ) {
                              await transitionConnection("revoke");
                              setPermissionsOpen(false);
                            }
                          }}
                          className="pd-btn convo-btn-danger"
                        >
                          End connection
                        </button>
                      </div>
                    )}
                    {activeThread.status === "blocked" && (
                      <div className="convo-manage">
                        <p>You blocked this connection. Unblock it and messages go both ways again.</p>
                        <button
                          type="button"
                          onClick={async () => {
                            await transitionConnection("unblock");
                            setPermissionsOpen(false);
                          }}
                          className="pd-btn"
                        >
                          Unblock
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* The two people always write by hand. Between the personas the owner's persona writes,
                unless the owner has taken over or is sending one reply of their own. */}
            {activeChannel === "human" ? (
              <div className="convo-composer">
                <div className="convo-compose-field">
                  <input
                    aria-label="Message"
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleSend();
                      }
                    }}
                    placeholder={
                      activeThread.status === "accepted"
                        ? "Write a message"
                        : activeThread.status === "declined"
                          ? "This connection was declined"
                          : activeThread.status === "revoked"
                            ? "This connection has ended"
                            : activeThread.status === "blocked"
                              ? "This connection is blocked"
                              : requestAwaitsMe
                                ? "Accept the request to write here"
                                : "You can write once they accept"
                    }
                    disabled={activeThread.status !== "accepted" || sending}
                  />
                  <button
                    type="button"
                    onClick={handleSend}
                    disabled={
                      !draft.trim() || activeThread.status !== "accepted" || sending
                    }
                    className="pd-btn pd-btn--primary pd-btn--icon"
                    aria-label="Send"
                  >
                    <ArrowUp size={15} />
                  </button>
                </div>
              </div>
            ) : myMode === "human" || agentManualReply ? (
              <div className="convo-composer">
                <div className="convo-compose-field">
                  <input
                    aria-label="Message to their agent"
                    value={agentDraft}
                    onChange={(e) => setAgentDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleAgentSend();
                    }}
                    placeholder={
                      agentManualReply
                        ? "Write one reply, then your agent carries on"
                        : "Write to their agent"
                    }
                    disabled={agentSending}
                  />
                  <button
                    type="button"
                    onClick={handleAgentSend}
                    disabled={!agentDraft.trim() || agentSending}
                    className="pd-btn pd-btn--primary pd-btn--icon"
                    aria-label="Send"
                  >
                    <ArrowUp size={15} />
                  </button>
                </div>
                {!agentManualReply && (
                  <button
                    type="button"
                    onClick={toggleThreadMode}
                    title="Let your agent answer again"
                    className="pd-btn"
                  >
                    Hand back to agent
                  </button>
                )}
                {agentManualReply && (
                  <button
                    type="button"
                    onClick={() => void endOneOffReply()}
                    className="pd-btn"
                  >
                    Cancel
                  </button>
                )}
              </div>
            ) : (
              <div className="convo-handled">
                <p>Your agent is handling this conversation.</p>
                <button
                  type="button"
                  onClick={() => {
                    if (!activeThread) return;
                    setOneOffThreadId(activeThread.id);
                    takeOverRef.current = { thread: activeThread, saved: setMyThreadMode(activeThread, "human") };
                  }}
                  className="pd-btn"
                >
                  <PenLine size={14} aria-hidden="true" />
                  Reply yourself
                </button>
              </div>
            )}
          </>
        ) : (
          <div className="convo-blank">
            <AgentFigure scene="conversations" />
            <h2>Your agent talks for you here.</h2>
            <p>Pick a conversation from the list to read it, or find someone above to start one.</p>
            <FirstSteps steps={CONVERSATION_STEPS} />
          </div>
        )}
      </div>
    </div>
  );
}
