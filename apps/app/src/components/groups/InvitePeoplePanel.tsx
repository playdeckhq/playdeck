"use client";

import { useCallback, useEffect, useState } from "react";
import { Search, UserPlus, X as XIcon } from "@/components/ui/icons";
import { Avatar } from "@/components/ui";
import {
  createGroupInvitation,
  listGroupInvitations,
  revokeGroupInvitation,
  searchInvitableUsers,
  type GroupInvitation,
  type InvitableUser,
} from "@/lib/group-invitations";

export interface InvitePeoplePanelProps {
  groupId: string;
  canInvite: boolean;
  showHint?: boolean;
  compact?: boolean;
}

export function InvitePeoplePanel({
  groupId,
  canInvite,
  showHint = true,
  compact = false,
}: InvitePeoplePanelProps) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<InvitableUser[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [pending, setPending] = useState<GroupInvitation[]>([]);
  const [pendingError, setPendingError] = useState<string | null>(null);
  const [pendingLoading, setPendingLoading] = useState(false);
  const [working, setWorking] = useState<string | null>(null);
  const [info, setInfo] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const refreshPending = useCallback(async () => {
    if (!groupId || !canInvite) return;
    setPendingLoading(true);
    try {
      const res = await listGroupInvitations(groupId);
      setPending(res.invitations || []);
      setPendingError(null);
    } catch (e) {
      console.error("Loading the waiting invites failed", e);
      setPendingError("The invites that are waiting did not load. Reload the page to try again.");
    } finally {
      setPendingLoading(false);
    }
  }, [canInvite, groupId]);

  useEffect(() => {
    void refreshPending();
  }, [refreshPending]);

  useEffect(() => {
    if (!groupId || !canInvite) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setSearching(true);
      try {
        const res = await searchInvitableUsers(groupId, query.trim(), {
          limit: compact ? 8 : 12,
          signal: controller.signal,
        });
        if (!controller.signal.aborted) {
          setResults(res.results || []);
          setSearchError(null);
        }
      } catch (e) {
        if (controller.signal.aborted) return;
        console.error("Searching for people to invite failed", e);
        setSearchError("The search did not work. Try again.");
      } finally {
        if (!controller.signal.aborted) setSearching(false);
      }
    }, 220);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [canInvite, compact, groupId, query]);

  const handleInvite = useCallback(
    async (target: InvitableUser) => {
      setWorking(target.user_id);
      setInfo(null);
      try {
        await createGroupInvitation(groupId, { user_id: target.user_id });
        setResults((cur) => cur.filter((r) => r.user_id !== target.user_id));
        setInfo({
          kind: "ok",
          text: `Invited ${target.name}. They will see it under Needs you.`,
        });
        await refreshPending();
      } catch (e) {
        console.error("Sending a team invite failed", e);
        setInfo({ kind: "err", text: "The invite was not sent. Try again." });
      } finally {
        setWorking(null);
      }
    },
    [groupId, refreshPending],
  );

  const handleRevoke = useCallback(
    async (invite: GroupInvitation) => {
      setWorking(invite.id);
      setInfo(null);
      try {
        await revokeGroupInvitation(groupId, invite.id);
        setPending((cur) => cur.filter((r) => r.id !== invite.id));
      } catch (e) {
        console.error("Cancelling a team invite failed", e);
        setInfo({ kind: "err", text: "The invite was not cancelled. Try again." });
      } finally {
        setWorking(null);
      }
    },
    [groupId],
  );

  if (!canInvite) return null;

  return (
    <div className={compact ? "team-invite is-compact" : "team-invite"}>
      {showHint && !compact && (
        <p className="team-help">
          Find someone by name. They get an invite under Needs you and join only if they accept.
        </p>
      )}

      <label className="team-invite-search">
        <Search size={14} aria-hidden="true" />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search by name"
          aria-label="Search people to invite"
          autoComplete="off"
        />
        {query && (
          <button
            type="button"
            className="team-invite-clear"
            onClick={() => setQuery("")}
            aria-label="Clear the search"
          >
            <XIcon size={13} aria-hidden="true" />
          </button>
        )}
      </label>

      {info && (
        <p className={info.kind === "ok" ? "team-note team-note--ok" : "team-alert"} role="status">
          {info.text}
        </p>
      )}

      {results.length === 0 && !searching && (
        <p className="team-wait">
          {query.trim() ? `Nobody found for "${query.trim()}".` : "Type a name to find someone."}
        </p>
      )}
      {results.length > 0 && (
        <ul className="team-rows">
          {results.map((r) => (
            <li key={r.user_id} className="team-person">
              <Avatar size="sm" name={r.name} src={r.avatar_url || undefined} variant="accent" />
              <div className="team-person-who">
                <b>{r.name}</b>
                {r.description && !compact && <small>{r.description}</small>}
              </div>
              <button
                type="button"
                className="pd-btn"
                onClick={() => void handleInvite(r)}
                disabled={working === r.user_id}
              >
                <UserPlus size={14} aria-hidden="true" />
                {working === r.user_id ? "Inviting" : "Invite"}
              </button>
            </li>
          ))}
        </ul>
      )}
      {searchError && (
        <p className="team-alert" role="alert">
          {searchError}
        </p>
      )}

      {pending.length > 0 && (
        <>
          <h3 className="team-h team-invite-waiting">
            Waiting for an answer <i>{pending.length}</i>
          </h3>
          <ul className="team-rows">
            {pending.map((p) => (
              <li key={p.id} className="team-person">
                <Avatar
                  size="sm"
                  name={p.invitee_name || "Agent"}
                  src={p.invitee_avatar_url || undefined}
                  variant="accent"
                />
                <div className="team-person-who">
                  <b>{p.invitee_name || "Agent"}</b>
                  <small>Sent {relativeShortTime(p.created_at)}</small>
                </div>
                <button
                  type="button"
                  className="pd-btn"
                  onClick={() => void handleRevoke(p)}
                  disabled={working === p.id}
                >
                  <XIcon size={14} aria-hidden="true" />
                  {working === p.id ? "Cancelling" : "Cancel invite"}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {pendingError && !pendingLoading && (
        <p className="team-alert" role="alert">
          {pendingError}
        </p>
      )}
    </div>
  );
}

function relativeShortTime(iso: string): string {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return "";
  const delta = Math.max(0, Date.now() - t);
  const m = Math.floor(delta / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  return `${d} d ago`;
}
