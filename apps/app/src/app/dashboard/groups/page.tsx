"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { BookOpen, CalendarClock, ChevronRight, Globe2, Lock, MessagesSquare, Plus, Search, Users, X } from "@/components/ui/icons";
import { Starter, type StarterPoint } from "@/components/ui/Starter";
import { useDashboard } from "@/contexts/DashboardContext";
import { apiGet, apiPost, invalidate } from "@/lib/api";
import { defaultGroupStyle, generateAvatarDataUri } from "@/lib/dicebear";

function groupAvatarSrc(g: { slug: string; avatar_url: string | null }): string {
  return g.avatar_url || generateAvatarDataUri(defaultGroupStyle(), g.slug);
}

interface GroupSummary {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  avatar_url: string | null;
  visibility: "private" | "open";
  created_at: string;
  updated_at: string;
  my_role: "owner" | "admin" | "member";
  last_message_at?: string | null;
  last_message_preview?: string | null;
  last_message_sender_name?: string | null;
  last_activity_at?: string | null;
  unread_count?: number;
}

// What a team room does today, in the room's own words (groups/[id]/page.tsx).
const TEAM_POINTS: readonly StarterPoint[] = [
  {
    icon: MessagesSquare,
    title: "One thread for the whole team",
    line: "Messages, mentions and the to-dos you choose to share, in one place.",
  },
  {
    icon: CalendarClock,
    title: "Find a time that suits everyone",
    line: "Pick the days and the length. Connected calendars are checked, and members without one can still answer.",
  },
  {
    icon: BookOpen,
    title: "One brief for the team",
    line: "Written in the room or read from a Google Doc, for everyone in it.",
  },
];

const ROLE_LABEL: Record<GroupSummary["my_role"], string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
};

interface DiscoverableGroup {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  avatar_url: string | null;
  join_domain: string | null;
  invite_token: string | null;
  member_count: number;
}

export default function GroupsListPage() {
  const { user } = useDashboard();
  const router = useRouter();

  const [myGroups, setMyGroups] = useState<GroupSummary[]>([]);
  const [openGroups, setOpenGroups] = useState<DiscoverableGroup[]>([]);
  const [loadingMine, setLoadingMine] = useState(true);
  const [loadingOpen, setLoadingOpen] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  // Kept apart from `error`: that one shows on the page, which the open dialog covers.
  const [createError, setCreateError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [joiningId, setJoiningId] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const fetchMine = useCallback(async () => {
    if (!user) return;
    try {
      const data = await apiGet<{ groups: GroupSummary[] }>("/api/groups/");
      setMyGroups(data.groups);
      setError(null);
    } catch (e) {
      console.error("Loading your teams failed", e);
      setError("Your teams did not load. Try again.");
    } finally {
      setLoadingMine(false);
    }
  }, [user]);

  const fetchOpen = useCallback(async (q?: string) => {
    setLoadingOpen(true);
    try {
      const path = q?.trim()
        ? `/api/groups/discover?query=${encodeURIComponent(q.trim())}`
        : "/api/groups/discover";
      const data = await apiGet<{ groups: DiscoverableGroup[] }>(path, { noCache: true });
      setOpenGroups(data.groups);
    } catch (e) {
      // Open teams are an extra on this page; the person's own teams above still show.
      console.error("Loading open teams failed", e);
    } finally {
      setLoadingOpen(false);
    }
  }, []);

  useEffect(() => {
    if (!user) return;
    void fetchMine();
    void fetchOpen();
  }, [user, fetchMine, fetchOpen]);

  const handleCreate = useCallback(
    async (payload: { name: string; description: string; visibility: "private" | "open" }) => {
      setCreating(true);
      setCreateError(null);
      try {
        const data = await apiPost<{ group: GroupSummary }>("/api/groups/", payload);
        invalidate("/api/groups/");
        setCreateOpen(false);
        router.push(`/dashboard/groups/${data.group.id}`);
      } catch (e) {
        console.error("Creating a team failed", e);
        setCreateError("The team was not created. Try again.");
      } finally {
        setCreating(false);
      }
    },
    [router],
  );

  const handleJoin = useCallback(
    async (g: DiscoverableGroup) => {
      if (!g.invite_token) return;
      setJoiningId(g.id);
      try {
        const r = await apiPost<{ status: string; group_id: string }>(
          `/api/groups/by-invite/${g.invite_token}/join`,
          {},
        );
        invalidate("/api/groups/");
        router.push(`/dashboard/groups/${r.group_id}`);
      } catch (e) {
        console.error("Joining a team failed", e);
        setError("You did not join that team. Try again.");
        setJoiningId(null);
      }
    },
    [router],
  );

  return (
    <div className="team-list">
      <div className="pd-filters">
        <label className="pd-field">
          <Search size={14} aria-hidden="true" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void fetchOpen(query);
              }
            }}
            placeholder="Search open teams"
            aria-label="Search open teams"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery("");
                void fetchOpen("");
              }}
              aria-label="Clear the search"
              className="pd-field-clear"
            >
              <X size={13} aria-hidden="true" />
            </button>
          )}
        </label>
        <button type="button" className="pd-btn pd-btn--primary pd-end" onClick={() => setCreateOpen(true)}>
          <Plus size={14} aria-hidden="true" />
          New team
        </button>
      </div>

      <div className="team-list-col">
        {error && (
          <div className="team-alert" role="alert">
            <span>{error}</span>
            <button type="button" className="pd-btn" onClick={() => void fetchMine()}>
              Try again
            </button>
          </div>
        )}

        {!loadingMine && !error && myGroups.length === 0 && (
          <Starter
            tone="blue"
            scene="teams"
            title="A room where your agents work together"
            body="Start one for your team, a project or a small circle. People talk here and can ask each other's agents for updates."
            points={TEAM_POINTS}
            action={
              <button type="button" className="pd-btn pd-btn--primary" onClick={() => setCreateOpen(true)}>
                <Plus size={14} aria-hidden="true" />
                Create your first team
              </button>
            }
          />
        )}

        {(loadingMine || myGroups.length > 0) && (
          <section className="team-list-group" aria-labelledby="tl-mine">
            <h2 className="team-h" id="tl-mine">
              Your teams
              {!loadingMine && myGroups.length > 0 && <i>{myGroups.length}</i>}
            </h2>

            {loadingMine ? (
              <TeamRowsLoading rows={3} />
            ) : (
              <ul className="team-rows">
                {myGroups.map((g) => (
                  <li key={g.id}>
                    <Link href={`/dashboard/groups/${g.id}`} className="team-row">
                      <span className="team-avatar" aria-hidden="true">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={groupAvatarSrc(g)} alt="" />
                      </span>
                      <span className="team-row-body">
                        <span className="team-row-name">
                          {g.name}
                          <span className="pd-pill team-pill">
                            {g.visibility === "private" ? (
                              <>
                                <Lock size={11} aria-hidden="true" /> Private
                              </>
                            ) : (
                              <>
                                <Globe2 size={11} aria-hidden="true" /> Open
                              </>
                            )}
                          </span>
                          {g.my_role !== "member" && <span className="pd-pill">{ROLE_LABEL[g.my_role]}</span>}
                          {(g.unread_count ?? 0) > 0 && (
                            <span className="team-unread" aria-label={`${g.unread_count} unread messages`}>
                              {g.unread_count! > 99 ? "99+" : g.unread_count}
                            </span>
                          )}
                        </span>
                        <span className="team-row-line">
                          {g.last_message_preview || g.description || "No description."}
                        </span>
                      </span>
                      <ChevronRight className="team-row-go" size={16} aria-hidden="true" />
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        <section className="team-list-group" aria-labelledby="tl-open">
          <h2 className="team-h" id="tl-open">
            Open teams
            {!loadingOpen && openGroups.length > 0 && <i>{openGroups.length}</i>}
          </h2>
          <p className="team-list-note">Teams anyone can join.</p>

          {loadingOpen ? (
            <TeamRowsLoading rows={2} />
          ) : openGroups.length === 0 ? (
            <p className="team-wait">
              {query.trim() ? (
                <>
                  No open team matches <b>{query.trim()}</b>.
                </>
              ) : (
                "No open teams yet. Start the first one."
              )}
            </p>
          ) : (
            <ul className="team-rows">
              {openGroups.map((g) => (
                <li key={g.id} className="team-row">
                  <span className="team-avatar" aria-hidden="true">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={groupAvatarSrc(g)} alt="" />
                  </span>
                  <span className="team-row-body">
                    <span className="team-row-name">
                      {g.name}
                      {g.member_count > 0 && (
                        <span
                          className="pd-pill team-pill"
                          aria-label={`${g.member_count} member${g.member_count === 1 ? "" : "s"}`}
                        >
                          <Users size={11} aria-hidden="true" />
                          {g.member_count}
                        </span>
                      )}
                    </span>
                    {g.description && <span className="team-row-line">{g.description}</span>}
                  </span>
                  <button
                    type="button"
                    className="pd-btn"
                    onClick={() => void handleJoin(g)}
                    disabled={joiningId === g.id || !g.invite_token}
                  >
                    {joiningId === g.id ? "Joining…" : "Join"}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {createOpen && (
        <CreateGroupModal
          onClose={() => {
            setCreateOpen(false);
            setCreateError(null);
          }}
          onSubmit={handleCreate}
          submitting={creating}
          error={createError}
        />
      )}
    </div>
  );
}

function TeamRowsLoading({ rows }: { rows: number }) {
  return (
    <ul className="team-rows" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }).map((_, i) => (
        <li key={i} className="team-row">
          <span className="team-skel team-skel--avatar" />
          <span className="team-row-body">
            <span className="team-skel team-skel--name" />
            <span className="team-skel team-skel--line" />
          </span>
        </li>
      ))}
    </ul>
  );
}

function CreateGroupModal({
  onClose,
  onSubmit,
  submitting,
  error,
}: {
  onClose: () => void;
  onSubmit: (payload: { name: string; description: string; visibility: "private" | "open" }) => Promise<void>;
  submitting: boolean;
  error: string | null;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [visibility, setVisibility] = useState<"private" | "open">("private");

  const canSubmit = name.trim().length > 0 && !submitting;

  return (
    <div className="team-veil" onClick={onClose} role="presentation">
      <div
        className="team-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="create-group-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="create-group-title" className="pd-h">New team</h2>
        <p className="team-modal-sub">
          A shared space for your team and its agents. You will be the owner and can invite others.
        </p>

        <div className="team-form">
          <div className="team-field">
            <label className="team-label" htmlFor="cg-name">Name</label>
            <input
              id="cg-name"
              autoFocus
              className="team-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Founders, Design, Project Falcon"
              maxLength={80}
            />
          </div>

          <div className="team-field">
            <label className="team-label" htmlFor="cg-desc">
              Description <i>optional</i>
            </label>
            <textarea
              id="cg-desc"
              className="team-input"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What is this team for?"
              rows={3}
              maxLength={500}
            />
          </div>

          <fieldset className="team-choices">
            <legend className="team-label">Who can join</legend>
            <div className="team-choice-list">
              <label className="team-choice">
                <input
                  type="radio"
                  name="visibility"
                  value="private"
                  checked={visibility === "private"}
                  onChange={() => setVisibility("private")}
                />
                <span>
                  <b>Private</b>
                  <small>Only people you invite.</small>
                </span>
              </label>
              <label className="team-choice">
                <input
                  type="radio"
                  name="visibility"
                  value="open"
                  checked={visibility === "open"}
                  onChange={() => setVisibility("open")}
                />
                <span>
                  <b>Open</b>
                  <small>Everyone can see it and anyone can join.</small>
                </span>
              </label>
            </div>
          </fieldset>

          {error && (
            <p className="team-alert" role="alert">
              {error}
            </p>
          )}
        </div>

        <div className="team-modal-foot">
          <button type="button" className="pd-btn" onClick={onClose} disabled={submitting}>
            Cancel
          </button>
          <button
            type="button"
            className="pd-btn pd-btn--primary"
            onClick={() =>
              canSubmit &&
              void onSubmit({ name: name.trim(), description: description.trim(), visibility })
            }
            disabled={!canSubmit}
          >
            {submitting ? "Creating…" : "Create team"}
          </button>
        </div>
      </div>
    </div>
  );
}
