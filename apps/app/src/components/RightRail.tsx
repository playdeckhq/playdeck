"use client";

import { useEffect, useState } from "react";
import { getSupabase } from "@/lib/supabase";
import { useDashboard } from "@/contexts/DashboardContext";
import { usePeerNames } from "@/lib/network";

interface AgentCall {
  id: string;
  peer_agent_id: string;
  peer_task_id: string | null;
  status: string;
  last_state: string | null;
  answer_text: string | null;
  last_event: unknown;
  created_at: string;
  origin_ref: { tool?: string; entity_id?: string } | null;
}

const callPeerLabel = (c: AgentCall, names: Map<string, string>) => {
  // Never show raw agent/service IDs to end users: the peer's name when the network knows it, else what kind of call it was.
  const known = names.get(c.peer_agent_id);
  if (known) return known;
  const origin = c.origin_ref;
  if (origin?.entity_id?.startsWith("zns:svc:")) return "Service call";
  if (origin?.entity_id?.startsWith("zns:")) return "Agent call";
  return "Network call";
};

const friendlyPreview = (text: string | null): string => {
  if (!text) return "Waiting for the agent…";
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    return trimmed.slice(0, 80);
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return `Received ${parsed.length} item${parsed.length === 1 ? "" : "s"}`;
    }
    const keys = Object.keys(parsed);
    // Look for a human-readable summary field first.
    const summaryKey = keys.find((k) =>
      ["summary", "reply_text", "result", "answer", "text"].includes(k),
    );
    if (summaryKey) {
      const value = parsed[summaryKey];
      if (typeof value === "string") return value.slice(0, 80);
    }
    return `Received response with ${keys.length} field${keys.length === 1 ? "" : "s"}`;
  } catch {
    return trimmed.slice(0, 80);
  }
};

// A2A task-lifecycle states (submitted → working → completed/failed) the
// peer reports via last_state — friendlier labels than a flat "pending"
// for the whole in-flight window.
const IN_FLIGHT_STATE_LABELS: Record<string, string> = {
  working: "Working",
  submitted: "Queued",
  "input-required": "Needs an answer",
  "auth-required": "Needs sign-in",
};

// pending → waiting on the peer; received → answer (or terminal) is in.
const callStatusLabel = (c: AgentCall): { text: string; tone: string } => {
  if (c.status === "received") return { text: "Done", tone: "done" };
  if (c.status === "failed") return { text: "Failed", tone: "warn" };
  if (c.status === "expired") return { text: "No answer", tone: "warn" };
  const stateLabel = c.last_state ? IN_FLIGHT_STATE_LABELS[c.last_state] : undefined;
  return { text: stateLabel || "Waiting", tone: "pending" };
};

/** The persona's calls to other agents, as one part of the Today panel. Shown only once there is a call. */
export default function RightRail() {
  const { user } = useDashboard();
  const [calls, setCalls] = useState<AgentCall[]>([]);
  const [selected, setSelected] = useState<AgentCall | null>(null);
  const peerIds = Array.from(new Set(calls.map((c) => c.peer_agent_id))).sort().join(" ");
  const peerNames = usePeerNames(peerIds);

  // Agent/service calls our persona made. The row lands "pending" the moment
  // we dispatch and flips to "received" (with an answer) when the peer's push
  // arrives — both via realtime.
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    const sb = getSupabase();

    const upsert = (row: AgentCall) =>
      setCalls((prev) => {
        const idx = prev.findIndex((c) => c.id === row.id);
        if (idx === -1) return [row, ...prev].slice(0, 20);
        const next = [...prev];
        next[idx] = { ...next[idx], ...row };
        return next;
      });

    // Authoritative load. We also poll on an interval so the panel works even
    // if realtime isn't enabled for the table — a just-dispatched call shows
    // up within a few seconds either way.
    const fetchCalls = async () => {
      const { data } = await sb
        .from("outbound_callbacks")
        .select("id,peer_agent_id,peer_task_id,status,last_state,answer_text,last_event,created_at,origin_ref")
        .eq("user_id", user.id)
        .order("created_at", { ascending: false })
        .limit(20);
      if (!cancelled && data) setCalls(data as AgentCall[]);
    };

    fetchCalls();
    const interval = setInterval(fetchCalls, 8000);

    const channel = sb
      .channel(`rail-agent-calls-${user.id}`)
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "outbound_callbacks", filter: `user_id=eq.${user.id}` },
        (payload) => upsert(payload.new as AgentCall),
      )
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "outbound_callbacks", filter: `user_id=eq.${user.id}` },
        (payload) => {
          const row = payload.new as AgentCall;
          upsert(row);
          // Keep an open modal in sync if its call just resolved.
          setSelected((sel) => (sel && sel.id === row.id ? { ...sel, ...row } : sel));
        },
      )
      .subscribe();

    return () => {
      cancelled = true;
      clearInterval(interval);
      sb.removeChannel(channel);
    };
  }, [user]);

  const hasCalls = calls.length > 0;

  // Close the modal on Escape.
  useEffect(() => {
    if (!selected) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSelected(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected]);

  if (!hasCalls) return null;

  return (
    <>
      <h4>
        Agent calls<span>{calls.length}</span>
      </h4>
      <div className="tp-calls">
        {calls.map((c) => {
          const status = callStatusLabel(c);
          return (
            <button
              type="button"
              key={c.id}
              className="rail-call"
              onClick={() => setSelected(c)}
            >
              <div className="rail-call-body">
                <div className="rail-card-title">{callPeerLabel(c, peerNames)}</div>
                <div className="rail-card-sub">
                  {friendlyPreview(c.answer_text)}
                </div>
              </div>
              <span className={`rail-call-status ${status.tone}`}>{status.text}</span>
            </button>
          );
        })}
      </div>

      {selected && (
        <div className="modal-scrim" onClick={() => setSelected(null)}>
          <div
            className="agent-call-modal"
            role="dialog"
            aria-modal="true"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="agent-call-modal-header">
              <div className="agent-call-modal-title">{callPeerLabel(selected, peerNames)}</div>
              <span className={`rail-call-status ${callStatusLabel(selected).tone}`}>
                {callStatusLabel(selected).text}
              </span>
              <button
                type="button"
                className="agent-call-modal-close"
                onClick={() => setSelected(null)}
                aria-label="Close"
              >
                ×
              </button>
            </div>

            <div className="agent-call-modal-body">
              {selected.origin_ref?.tool && (
                <div className="agent-call-row">
                  <span className="k">Via</span>
                  <span className="v">{selected.origin_ref.tool}</span>
                </div>
              )}
              <div className="agent-call-row">
                <span className="k">Status</span>
                <span className="v">{callStatusLabel(selected).text}</span>
              </div>
              <div className="agent-call-row">
                <span className="k">Dispatched</span>
                <span className="v">{new Date(selected.created_at).toLocaleString()}</span>
              </div>

              <div className="agent-call-modal-section">
                <div className="rail-call-label">Answer</div>
                {selected.answer_text ? (
                  <pre className="rail-call-pre">{friendlyPreview(selected.answer_text)}</pre>
                ) : (
                  <div className="rail-call-muted">
                    No answer yet.
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
