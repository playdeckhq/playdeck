"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { CalendarCheck, CalendarClock, CalendarX, Hourglass, MapPin, MessageSquare } from "@/components/ui/icons";

import { getSupabase } from "@/lib/supabase";
import { meetingStatusLabel } from "@/lib/meetingStatus";
import { authFetch, apiFailure } from "@/lib/api";
import { WaitLine } from "@/components/ui/DotGrid";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

interface MeetingTask {
  id: string;
  thread_id: string;
  status: "proposed" | "countered" | "accepted" | "scheduled" | "declined" | "cancelled" | "book_failed";
  initiator_user_id: string;
  recipient_user_id: string;
  payload: {
    title?: string;
    start_time?: string;
    end_time?: string;
    location?: string;
    description?: string;
  };
  history: { at: string; actor_user_id: string; action: string }[];
  created_at: string;
}

type Mode = "awaiting_me" | "awaiting_them" | "scheduled";

function formatMeetingTime(start?: string, end?: string): string {
  if (!start || !end) return "Time not set yet";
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

/** The tile that starts a row: where the meeting stands, as a picture. */
function StateIcon({ task, mode }: { task: MeetingTask; mode: Mode }) {
  if (task.status === "book_failed") {
    return (
      <span className="tk-ico tk-ico--stop" aria-hidden="true">
        <CalendarX size={14} />
      </span>
    );
  }
  if (task.status === "scheduled") {
    return (
      <span className="tk-ico tk-ico--ok" aria-hidden="true">
        <CalendarCheck size={14} />
      </span>
    );
  }
  if (mode === "awaiting_me") {
    return (
      <span className="tk-ico tk-ico--wait" aria-hidden="true">
        <Hourglass size={14} />
      </span>
    );
  }
  return (
    <span className="tk-ico" aria-hidden="true">
      <CalendarClock size={14} />
    </span>
  );
}

/** Green once it is in the calendar, red when booking failed, amber while it waits for the owner. */
function pillClass(task: MeetingTask, mode: Mode): string {
  if (task.status === "book_failed") return "pd-pill pd-pill--stop";
  if (task.status === "scheduled") return "pd-pill pd-pill--ok";
  if (mode === "awaiting_me") return "pd-pill pd-pill--wait";
  return "pd-pill";
}

/**
 * Every meeting the persona is arranging, across all conversations, in three lists: the ones that need the
 * owner's answer, the ones waiting on the other person, and the ones already booked.
 */
export default function TasksPanel() {
  const router = useRouter();
  const [userId, setUserId] = useState<string | null>(null);
  const [awaitingMe, setAwaitingMe] = useState<MeetingTask[]>([]);
  const [awaitingThem, setAwaitingThem] = useState<MeetingTask[]>([]);
  const [scheduled, setScheduled] = useState<MeetingTask[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    getSupabase()
      .auth.getSession()
      .then(({ data }) => setUserId(data.session?.user?.id ?? null));
  }, []);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;

    const reload = async () => {
      let failed = false;
      try {
        const res = await authFetch(`${API}/api/meetings/pending/${userId}`);
        if (!res.ok) throw await apiFailure(res);
        const data = await res.json();
        if (cancelled) return;
        setAwaitingMe(data.awaiting_me || []);
        setAwaitingThem(data.awaiting_them || []);
      } catch (e) {
        console.error("Failed to load pending tasks:", e);
        failed = true;
      }

      // Scheduled meetings come from the same table; pull via supabase client
      // since the pending endpoint excludes terminal-ish states.
      try {
        const sb = getSupabase();
        const { data: rows } = await sb
          .from("agent_tasks")
          .select("*")
          .or(`initiator_user_id.eq.${userId},recipient_user_id.eq.${userId}`)
          .eq("status", "scheduled")
          .order("created_at", { ascending: false });
        if (!cancelled && rows) setScheduled(rows as MeetingTask[]);
      } catch (e) {
        console.error("Failed to load scheduled tasks:", e);
        failed = true;
      }

      if (!cancelled) {
        setLoadFailed(failed);
        setLoading(false);
      }
    };

    reload();

    // Realtime: any change to agent_tasks for me triggers a refetch.
    // Cheap because the lists are small and the endpoint is fast.
    const sb = getSupabase();
    const channel = sb
      .channel(`tasks-panel-${userId}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "agent_tasks" },
        (payload) => {
          // The change carries the row as it is now, or as it was when it is a deletion. Either names both people.
          const row: { initiator_user_id?: string; recipient_user_id?: string } = { ...payload.old, ...payload.new };
          if (row.initiator_user_id === userId || row.recipient_user_id === userId) {
            reload();
          }
        }
      )
      .subscribe();

    return () => {
      cancelled = true;
      sb.removeChannel(channel);
    };
  }, [userId]);

  const respond = async (
    taskId: string,
    action: "accept" | "decline" | "cancel"
  ) => {
    if (!userId) return;
    setBusy(taskId);
    setNote(null);
    try {
      const res = await authFetch(`${API}/api/meetings/${taskId}/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ actor_user_id: userId, action }),
      });
      if (!res.ok) throw await apiFailure(res);
      // The realtime subscription will rebuild the lists shortly.
    } catch (e) {
      console.error("Failed to respond:", e);
      setNote("Your answer was not sent. Try again.");
    } finally {
      setBusy(null);
    }
  };

  if (loading) {
    return (
      <div className="tk">
        <WaitLine className="tk-none" label="Loading" />
      </div>
    );
  }

  const openConversation = (m: MeetingTask) => router.push(`/dashboard/messages?thread=${m.thread_id}`);

  const renderRow = (m: MeetingTask, mode: Mode) => {
    const isInitiator = m.initiator_user_id === userId;

    return (
      <li key={m.id} className="tk-row">
        <StateIcon task={m} mode={mode} />
        <div className="tk-body">
          <p className="tk-title">{m.payload?.title || "Untitled meeting"}</p>
          <p className="tk-when">{formatMeetingTime(m.payload?.start_time, m.payload?.end_time)}</p>
          {m.payload?.location && (
            <p className="tk-where">
              <MapPin size={14} aria-hidden="true" />
              <span>{m.payload.location}</span>
            </p>
          )}
        </div>
        <span className={pillClass(m, mode)}>
          {meetingStatusLabel({
            status: m.status,
            awaitingMe: mode === "awaiting_me",
            iProposed: m.initiator_user_id === userId,
          })}
        </span>

        <div className="tk-actions">
          {mode === "awaiting_me" && (
            <>
              <button
                type="button"
                className="pd-btn pd-btn--primary"
                onClick={() => respond(m.id, "accept")}
                disabled={busy === m.id}
              >
                Accept
              </button>
              <button type="button" className="pd-btn" onClick={() => openConversation(m)}>
                Change or decline
              </button>
            </>
          )}
          {mode === "awaiting_them" && isInitiator && (
            <button type="button" className="pd-btn" onClick={() => respond(m.id, "cancel")} disabled={busy === m.id}>
              Withdraw
            </button>
          )}
          <button type="button" className="pd-btn tk-open" onClick={() => openConversation(m)}>
            <MessageSquare size={14} aria-hidden="true" />
            Open conversation
          </button>
        </div>
      </li>
    );
  };

  const groups: { mode: Mode; label: string; none: string; tasks: MeetingTask[] }[] = [
    { mode: "awaiting_me", label: "Needs you", none: "Nothing needs your answer right now.", tasks: awaitingMe },
    { mode: "awaiting_them", label: "Waiting for them", none: "You are not waiting on anyone.", tasks: awaitingThem },
    { mode: "scheduled", label: "Booked", none: "No meetings are booked yet.", tasks: scheduled },
  ];

  return (
    <div className="tk">
      <header className="tk-head">
        <h1 className="pd-h">Tasks</h1>
        <p>Meetings your agent is arranging, across all your conversations.</p>
      </header>

      {loadFailed && (
        <p className="tk-note" role="alert">
          Your tasks did not all load. Reload the page to try again.
        </p>
      )}
      {note && (
        <p className="tk-note" role="alert">
          {note}
        </p>
      )}

      {groups.map((group) => (
        <section key={group.mode} className="tk-group" aria-label={group.label}>
          <h2>
            {group.label} <i>{group.tasks.length}</i>
          </h2>
          {group.tasks.length === 0 ? (
            <p className="tk-none">{group.none}</p>
          ) : (
            <ul>{group.tasks.map((m) => renderRow(m, group.mode))}</ul>
          )}
        </section>
      ))}
    </div>
  );
}
