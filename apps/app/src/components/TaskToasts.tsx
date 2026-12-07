"use client";

/**
 * Global task notifier — listens for `agent_tasks` realtime events and
 * shows ephemeral toast cards so the user learns about meeting proposals,
 * counters, accepts, and bookings even when they aren't currently looking
 * at the relevant thread. Click a toast to jump to the thread.
 *
 * Mounted once at the dashboard layout level. The newest toast sits in
 * front and the earlier ones tuck in behind it with a count; each gets its
 * full few seconds in front before it goes, and × dismisses it early.
 */

import { useEffect, useState, useCallback } from "react";
import { useRouter } from "next/navigation";
import {
  Calendar,
  CornerUpLeft,
  CheckCircle,
  AlertTriangle,
  X,
} from "@/components/ui/icons";
import { getSupabase } from "@/lib/supabase";

type Tone = "info" | "success" | "warn" | "danger";

interface Toast {
  id: string;
  threadId: string;
  taskId: string;
  title: string;
  body: string;
  tone: Tone;
}

const TOAST_TTL_MS = 8000;

interface AgentTask {
  id: string;
  thread_id: string;
  status: string;
  initiator_user_id: string | null;
  recipient_user_id: string | null;
  payload?: { title?: string };
  /** One entry per side whose calendar holds the event; a side with no calendar connected has none. */
  calendar_event_ids?: { initiator?: string; recipient?: string } | null;
}

function describeChange(
  task: AgentTask,
  meIsInitiator: boolean,
): { title: string; body: string; tone: Tone } | null {
  const status = task.status;
  const title = task.payload?.title || "Untitled meeting";

  if (status === "proposed") {
    if (meIsInitiator) return null;
    return {
      title: "New meeting proposal",
      body: `Someone wants to schedule "${title}" with you.`,
      tone: "info",
    };
  }
  if (status === "countered") {
    return {
      title: "Meeting countered",
      body: `The other side suggested a different time for "${title}".`,
      tone: "warn",
    };
  }
  if (status === "accepted") {
    return {
      title: "Meeting accepted",
      body: `"${title}" was accepted. I'm booking calendars now.`,
      tone: "success",
    };
  }
  if (status === "scheduled") {
    const onMyCalendar = Boolean(task.calendar_event_ids?.[meIsInitiator ? "initiator" : "recipient"]);
    if (onMyCalendar) {
      return {
        title: "On your calendar",
        body: `"${title}" is confirmed and on your calendar.`,
        tone: "success",
      };
    }
    return {
      title: "Meeting confirmed",
      body: `"${title}" is confirmed. No calendar is connected, so add it from the thread.`,
      tone: "success",
    };
  }
  if (status === "book_failed") {
    return {
      title: "Couldn't book that one",
      body: `"${title}" didn't make it onto a calendar. Open the thread to retry.`,
      tone: "danger",
    };
  }
  return null;
}

const TONE_ICON: Record<Tone, typeof Calendar> = {
  info:    Calendar,
  warn:    CornerUpLeft,
  success: CheckCircle,
  danger:  AlertTriangle,
};

// How many earlier toasts are drawn as edges behind the front one. The count beside it says how many there are.
const EDGES_SHOWN = 2;

export default function TaskToasts() {
  const router = useRouter();
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [userId, setUserId] = useState<string | null>(null);

  useEffect(() => {
    getSupabase()
      .auth.getSession()
      .then(({ data }) => setUserId(data.session?.user?.id ?? null));
  }, []);

  const dismiss = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushToast = useCallback((toast: Toast) => {
    setToasts((prev) => {
      // Replace any existing toast for the same task id so we don't pile
      // up "proposed → countered → accepted" notifications.
      const filtered = prev.filter((t) => t.taskId !== toast.taskId);
      return [...filtered, toast];
    });
  }, []);

  // Only the toast in front runs out. One tucked behind starts its time when it comes to the front, so none
  // goes unread behind another.
  const frontId = toasts.length > 0 ? toasts[toasts.length - 1].id : null;
  useEffect(() => {
    if (frontId === null) return;
    const timer = setTimeout(() => dismiss(frontId), TOAST_TTL_MS);
    return () => clearTimeout(timer);
  }, [frontId, dismiss]);

  useEffect(() => {
    if (!userId) return;

    const sb = getSupabase();
    const channel = sb
      .channel(`task-toasts-${userId}`)
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "agent_tasks" },
        (payload) => {
          const task = payload.new as AgentTask;
          if (
            task.initiator_user_id !== userId &&
            task.recipient_user_id !== userId
          )
            return;
          const desc = describeChange(task, task.initiator_user_id === userId);
          if (!desc) return;
          pushToast({
            id: `${task.id}-${task.status}-${Date.now()}`,
            threadId: task.thread_id,
            taskId: task.id,
            ...desc,
          });
        },
      )
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "agent_tasks" },
        (payload) => {
          const task = payload.new as AgentTask;
          const old = payload.old as AgentTask;
          if (
            task.initiator_user_id !== userId &&
            task.recipient_user_id !== userId
          )
            return;
          if (old?.status === task.status) return;
          const desc = describeChange(task, task.initiator_user_id === userId);
          if (!desc) return;
          pushToast({
            id: `${task.id}-${task.status}-${Date.now()}`,
            threadId: task.thread_id,
            taskId: task.id,
            ...desc,
          });
        },
      )
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "callback_results",
          filter: `user_id=eq.${userId}`,
        },
        (payload) => {
          // Inbound A2A push notification — another persona's reply
          // landed asynchronously. Surface it as a toast so the user
          // notices even if they're on a different page; clicking
          // jumps to the source thread.
          const row = payload.new as {
            id: string;
            thread_id: string;
            peer_agent_id: string;
            reply_text: string | null;
            task_state: string;
          };
          const peerLabel = row.peer_agent_id.includes(":")
            ? row.peer_agent_id.split(":").pop()!.slice(0, 8)
            : row.peer_agent_id.slice(0, 8);
          const body =
            row.reply_text?.trim() ||
            (row.task_state === "completed"
              ? "They acknowledged."
              : `Status: ${row.task_state}`);
          pushToast({
            id: `cb-${row.id}-${Date.now()}`,
            threadId: row.thread_id,
            taskId: row.id,
            title: `Reply from ${peerLabel}`,
            body,
            tone:
              row.task_state === "failed" || row.task_state === "rejected"
                ? "warn"
                : "info",
          });
        },
      )
      .subscribe();

    return () => {
      sb.removeChannel(channel);
    };
  }, [userId, pushToast]);

  const front = toasts[toasts.length - 1];
  if (!front) return null;
  const behind = toasts.length - 1;
  const Icon = TONE_ICON[front.tone];

  return (
    <div className="task-toast-stack" data-edges={Math.min(behind, EDGES_SHOWN)}>
      <div
        key={front.id}
        className={`task-toast is-${front.tone}`}
        role="status"
        onClick={() => {
          router.push(`/dashboard/messages?thread=${front.threadId}`);
          dismiss(front.id);
        }}
      >
        <span className="task-toast-tile" aria-hidden="true">
          <Icon size={14} strokeWidth={2.2} />
        </span>
        <div className="task-toast-words">
          <p className="task-toast-title">{front.title}</p>
          <p className="task-toast-body">{front.body}</p>
        </div>
        {behind > 0 && <span className="task-toast-count">{behind} more</span>}
        <button
          type="button"
          className="task-toast-dismiss"
          onClick={(e) => {
            e.stopPropagation();
            dismiss(front.id);
          }}
          aria-label="Dismiss"
        >
          <X size={14} strokeWidth={1.5} />
        </button>
      </div>
    </div>
  );
}
