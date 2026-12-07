"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import {
  Archive,
  ArrowLeft,
  Copy,
  Check,
  RefreshCw,
  Pencil,
  Shield,
  User as UserIcon,
  UserMinus,
  ChevronDown,
  Crown,
  Calendar,
  FileText,
  MessageCircle,
} from "@/components/ui/icons";
import type { IconComponent } from "@/components/ui/icons";
import { DotGrid, PageWait, WaitLine } from "@/components/ui/DotGrid";
import { Avatar, AvatarPicker } from "@/components/ui";
import { useDashboard } from "@/contexts/DashboardContext";
import { apiDelete, apiGet, apiPatch, apiPost, invalidate } from "@/lib/api";
import { defaultGroupStyle, generateAvatarDataUri } from "@/lib/dicebear";
import { InvitePeoplePanel } from "@/components/groups/InvitePeoplePanel";

interface Group {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  avatar_url: string | null;
  visibility: "private" | "open";
  owner_user_id: string;
  invite_token: string | null;
  archived_at: string | null;
  join_domain: string | null;
}

interface Member {
  user_id: string;
  agent_id: string | null;
  role: "owner" | "admin" | "member";
  permissions: Record<string, boolean>;
  joined_at: string;
  display_name: string;
  avatar_url: string | null;
}

const ROLE_LABEL: Record<Member["role"], string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
};

export default function GroupSettingsPage() {
  const params = useParams<{ id: string }>();
  const groupId = params?.id;
  const { user } = useDashboard();
  const router = useRouter();

  const [group, setGroup] = useState<Group | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [visibility, setVisibility] = useState<"private" | "open">("private");
  const [joinDomain, setJoinDomain] = useState("");
  const [savingDetails, setSavingDetails] = useState(false);
  const [savedTick, setSavedTick] = useState(0);

  const [inviteCopied, setInviteCopied] = useState(false);
  const [rotating, setRotating] = useState(false);

  const myMembership = useMemo(
    () => members.find((m) => m.user_id === user?.id) ?? null,
    [members, user?.id],
  );
  const isOwner = myMembership?.role === "owner";
  const canManage = isOwner || myMembership?.role === "admin";

  const fetchAll = useCallback(async () => {
    if (!groupId) return;
    try {
      const [g, ms] = await Promise.all([
        apiGet<{ group: Group; member_count: number }>(`/api/groups/${groupId}`),
        apiGet<{ members: Member[] }>(`/api/groups/${groupId}/members`),
      ]);
      setGroup(g.group);
      setName(g.group.name);
      setDescription(g.group.description || "");
      setVisibility(g.group.visibility);
      setJoinDomain(g.group.join_domain || "");
      setMembers(ms.members);
      setNotFound(false);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "";
      if (msg.toLowerCase().includes("not found")) {
        setNotFound(true);
      } else {
        console.error("Loading the team settings failed", e);
        setError("The settings did not load. Reload the page to try again.");
      }
    } finally {
      setLoading(false);
    }
  }, [groupId]);

  useEffect(() => {
    if (!groupId) return;
    let cancelled = false;
    (async () => {
      try {
        const [g, ms] = await Promise.all([
          apiGet<{ group: Group; member_count: number }>(`/api/groups/${groupId}`),
          apiGet<{ members: Member[] }>(`/api/groups/${groupId}/members`),
        ]);
        if (cancelled) return;
        setGroup(g.group);
        setName(g.group.name);
        setDescription(g.group.description || "");
        setVisibility(g.group.visibility);
        setJoinDomain(g.group.join_domain || "");
        setMembers(ms.members);
        setNotFound(false);
      } catch (e) {
        if (cancelled) return;
        const msg = e instanceof Error ? e.message : "";
        if (msg.toLowerCase().includes("not found")) {
          setNotFound(true);
        } else {
          console.error("Loading the team settings failed", e);
          setError("The settings did not load. Reload the page to try again.");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [groupId]);

  const handleSaveDetails = useCallback(async () => {
    if (!groupId) return;
    setSavingDetails(true);
    setError(null);
    try {
      const r = await apiPatch<{ group: Group }>(`/api/groups/${groupId}`, {
        name: name.trim(),
        description: description.trim(),
        visibility,
        join_domain: visibility === "open" ? joinDomain.trim() : "",
      });
      setGroup(r.group);
      invalidate("/api/groups/");
      setSavedTick(Date.now());
    } catch (e) {
      console.error("Saving the team details failed", e);
      setError("That did not save. Try again.");
    } finally {
      setSavingDetails(false);
    }
  }, [groupId, name, description, visibility, joinDomain]);

  const inviteUrl = useMemo(() => {
    if (!group?.invite_token || !group?.slug) return null;
    if (typeof window === "undefined") return null;
    return `${window.location.origin}/g/${group.slug}/${group.invite_token}`;
  }, [group?.invite_token, group?.slug]);

  const handleCopyInvite = useCallback(async () => {
    if (!inviteUrl) return;
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setInviteCopied(true);
      window.setTimeout(() => setInviteCopied(false), 1800);
    } catch (e) {
      // The browser can refuse the clipboard. The link is on the page, so it can be copied by hand.
      console.error("Copying the invite link failed", e);
      setError("The link was not copied. Select it and copy it by hand.");
    }
  }, [inviteUrl]);

  const handleRotateInvite = useCallback(async () => {
    if (!groupId) return;
    setRotating(true);
    try {
      const r = await apiPost<{ invite_token: string; slug: string }>(
        `/api/groups/${groupId}/invite`,
        {},
      );
      setGroup((prev) => (prev ? { ...prev, invite_token: r.invite_token } : prev));
      invalidate(`/api/groups/${groupId}`);
    } catch (e) {
      console.error("Making a new invite link failed", e);
      setError("A new link was not made. Try again.");
    } finally {
      setRotating(false);
    }
  }, [groupId]);

  const handleChangeRole = useCallback(
    async (memberUid: string, role: "member" | "admin") => {
      if (!groupId) return;
      try {
        await apiPatch(`/api/groups/${groupId}/members/${memberUid}`, { role });
        invalidate(`/api/groups/${groupId}/members`);
        await fetchAll();
      } catch (e) {
        console.error("Changing a member's role failed", e);
        setError("The role did not change. Try again.");
      }
    },
    [groupId, fetchAll],
  );

  // The switch flips at once and goes back if the save fails. Reloading the whole list on
  // every flip would make the switches feel slow.
  const handleTogglePermission = useCallback(
    async (memberUid: string, key: string, next: boolean) => {
      if (!groupId) return;
      const prev = members;
      setMembers((cur) =>
        cur.map((m) =>
          m.user_id === memberUid
            ? { ...m, permissions: { ...m.permissions, [key]: next } }
            : m,
        ),
      );
      try {
        await apiPatch(`/api/groups/${groupId}/members/${memberUid}`, {
          permissions: { [key]: next },
        });
        invalidate(`/api/groups/${groupId}/members`);
      } catch (e) {
        console.error("Changing a member's permission failed", e);
        setMembers(prev);
        setError("That permission did not change. Try again.");
      }
    },
    [groupId, members],
  );

  const [expandedUid, setExpandedUid] = useState<string | null>(null);
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);

  const handleSaveAvatar = useCallback(
    async (dataUri: string) => {
      if (!groupId) return;
      const r = await apiPatch<{ group: Group }>(`/api/groups/${groupId}`, {
        avatar_url: dataUri,
      });
      setGroup(r.group);
      invalidate("/api/groups/");
    },
    [groupId],
  );

  const groupAvatarSrc =
    group?.avatar_url ||
    (group ? generateAvatarDataUri(defaultGroupStyle(), group.slug) : undefined);

  // The owner cannot take the team back afterwards, so this asks first. On success the page
  // goes to the team, where the new roles load fresh.
  const handleTransferOwner = useCallback(
    async (memberUid: string, memberName: string) => {
      if (!groupId) return;
      const ok = window.confirm(
        `Make ${memberName} the owner? You will become an admin and can no longer archive the team or hand it on.`,
      );
      if (!ok) return;
      try {
        await apiPost(`/api/groups/${groupId}/transfer-owner`, {
          new_owner_user_id: memberUid,
        });
        invalidate(`/api/groups/${groupId}`);
        router.push(`/dashboard/groups/${groupId}`);
      } catch (e) {
        console.error("Handing over the team failed", e);
        setError("The team was not handed over. Try again.");
      }
    },
    [groupId, router],
  );

  const handleRemoveMember = useCallback(
    async (memberUid: string) => {
      if (!groupId) return;
      const target = members.find((m) => m.user_id === memberUid);
      const label = target ? target.display_name : "this member";
      if (!window.confirm(`Remove ${label} from the team?`)) return;
      try {
        await apiDelete(`/api/groups/${groupId}/members/${memberUid}`);
        invalidate(`/api/groups/${groupId}/members`);
        await fetchAll();
      } catch (e) {
        console.error("Removing a member failed", e);
        setError("That person was not removed. Try again.");
      }
    },
    [groupId, members, fetchAll],
  );

  const handleArchive = useCallback(async () => {
    if (!groupId) return;
    if (!window.confirm("Archive this team? Members will no longer see it. Its messages are kept.")) return;
    try {
      await apiDelete(`/api/groups/${groupId}`);
      invalidate("/api/groups/");
      router.push("/dashboard/groups");
    } catch (e) {
      console.error("Archiving the team failed", e);
      setError("The team was not archived. Try again.");
    }
  }, [groupId, router]);

  if (notFound) {
    return (
      <div className="team-settings">
        <div className="team-lost">
          <b>This team is not here</b>
          <p>It may have been archived, or you are not a member of it.</p>
          <Link href="/dashboard/groups" className="pd-btn">
            <ArrowLeft size={14} aria-hidden="true" />
            Back to teams
          </Link>
        </div>
      </div>
    );
  }

  if (loading || !group) {
    return (
      <div className="team-settings">
        {error ? (
          <p className="team-loading" role="alert">
            {error}
          </p>
        ) : (
          <PageWait label="Loading the team" />
        )}
      </div>
    );
  }

  if (!canManage) {
    return (
      <div className="team-settings">
        <div className="team-lost">
          <b>You cannot change this team&rsquo;s settings</b>
          <p>Only owners and admins can change settings or invite people.</p>
          <Link href={`/dashboard/groups/${groupId}`} className="pd-btn">
            <ArrowLeft size={14} aria-hidden="true" />
            Back to the team
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="team-settings">
      <header className="team-settings-head">
        <Link href={`/dashboard/groups/${groupId}`} className="team-icon-btn" aria-label="Back to the team">
          <ArrowLeft size={16} aria-hidden="true" />
        </Link>
        <div className="team-settings-title">
          <h1 className="pd-h">{group.name}</h1>
          <p>Team settings</p>
        </div>
      </header>

      <div className="team-settings-col">
        {error && (
          <div className="team-alert" role="alert">
            <span>{error}</span>
            <button type="button" className="pd-btn" onClick={() => setError(null)}>
              Dismiss
            </button>
          </div>
        )}

        <section className="team-sec" aria-labelledby="ts-icon">
          <div className="team-sec-head">
            <h2 className="team-h" id="ts-icon">Team icon</h2>
            <p>The picture people see beside the team&rsquo;s name.</p>
          </div>
          <div className="team-icon-row">
            <button
              type="button"
              className="team-icon-edit"
              onClick={() => setAvatarPickerOpen(true)}
              aria-label="Change the team icon"
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={groupAvatarSrc} alt="" />
              <span aria-hidden="true">
                <Pencil size={16} />
              </span>
            </button>
            <button type="button" className="pd-btn" onClick={() => setAvatarPickerOpen(true)}>
              Change icon
            </button>
          </div>
        </section>

        <section className="team-sec" aria-labelledby="ts-details">
          <div className="team-sec-head">
            <h2 className="team-h" id="ts-details">Details</h2>
            <p>The name and description members see, and who can join.</p>
          </div>
          <div className="team-form">
            <div className="team-field">
              <label className="team-label" htmlFor="gs-name">Name</label>
              <input
                id="gs-name"
                className="team-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={80}
              />
            </div>

            <div className="team-field">
              <label className="team-label" htmlFor="gs-desc">Description</label>
              <textarea
                id="gs-desc"
                className="team-input"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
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
                    name="vis"
                    checked={visibility === "private"}
                    onChange={() => setVisibility("private")}
                  />
                  <span>
                    <b>Private</b>
                    <small>Only people you add or invite.</small>
                  </span>
                </label>
                <label className="team-choice">
                  <input
                    type="radio"
                    name="vis"
                    checked={visibility === "open"}
                    onChange={() => setVisibility("open")}
                  />
                  <span>
                    <b>Open</b>
                    <small>Anyone with the invite link can join.</small>
                  </span>
                </label>
              </div>
            </fieldset>

            {visibility === "open" && (
              <div className="team-field">
                <label className="team-label" htmlFor="gs-domain">
                  Email domain that can join in one step <i>optional</i>
                </label>
                <input
                  id="gs-domain"
                  className="team-input"
                  value={joinDomain}
                  onChange={(e) => setJoinDomain(e.target.value)}
                  placeholder="acme.com"
                  maxLength={120}
                />
                <p className="team-help">
                  People whose email ends in this domain are offered this team on their Teams page.
                  Leave it empty to switch this off.
                </p>
              </div>
            )}

            <div className="team-form-foot">
              <button
                type="button"
                className="pd-btn pd-btn--primary"
                onClick={() => void handleSaveDetails()}
                disabled={savingDetails}
              >
                {savingDetails ? "Saving…" : "Save details"}
              </button>
              {savedTick > 0 && !savingDetails && (
                <span className="team-saved" role="status">
                  <Check size={14} aria-hidden="true" />
                  Saved
                </span>
              )}
            </div>
          </div>
        </section>

        {canManage && (
          <section className="team-sec" aria-labelledby="ts-invite">
            <div className="team-sec-head">
              <h2 className="team-h" id="ts-invite">Invite people</h2>
              <p>Find someone by name. They get an invite under Needs you and join only if they accept.</p>
            </div>
            <InvitePeoplePanel groupId={groupId || ""} canInvite={canManage} showHint={false} />
          </section>
        )}

        <section className="team-sec" aria-labelledby="ts-link">
          <div className="team-sec-head">
            <h2 className="team-h" id="ts-link">Invite link</h2>
            <p>
              Anyone with this link can look at the team. Only people who are signed in can join.
              Make a new link to switch the old one off.
            </p>
          </div>
          <div className="team-link-row">
            <span className="team-link-box">{inviteUrl || "No link yet"}</span>
            <button
              type="button"
              className="pd-btn"
              onClick={() => void handleCopyInvite()}
              disabled={!inviteUrl}
            >
              {inviteCopied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
              {inviteCopied ? "Copied" : "Copy"}
            </button>
            <button
              type="button"
              className="pd-btn"
              onClick={() => void handleRotateInvite()}
              disabled={rotating}
            >
              {rotating ? <DotGrid /> : <RefreshCw size={14} aria-hidden="true" />}
              {rotating ? "Making a new link" : "New link"}
            </button>
          </div>
        </section>

        <section className="team-sec" aria-labelledby="ts-members">
          <div className="team-sec-head">
            <h2 className="team-h" id="ts-members">
              Members <i>{members.length}</i>
            </h2>
            <p>Who is in this team, and what each person can do here.</p>
          </div>
          <ul className="team-rows">
            {members.map((m) => {
              const isSelf = m.user_id === user?.id;
              const expanded = expandedUid === m.user_id;
              const isOwnerRow = m.role === "owner";
              return (
                <li key={m.user_id}>
                  <div className="team-member-row">
                    <Avatar
                      size="sm"
                      name={m.display_name}
                      src={m.avatar_url || undefined}
                      variant="accent"
                    />
                    <div className="team-member-who">
                      <span className="team-member-name">
                        {m.display_name}
                        {isSelf && <span className="pd-pill">You</span>}
                      </span>
                      <span className="team-member-role">{ROLE_LABEL[m.role]}</span>
                    </div>
                    {!isOwnerRow && (
                      <div className="team-member-acts">
                        <button
                          type="button"
                          className="pd-btn"
                          onClick={() => setExpandedUid(expanded ? null : m.user_id)}
                          aria-expanded={expanded}
                        >
                          Permissions
                          <ChevronDown
                            className={expanded ? "team-turn is-up" : "team-turn"}
                            size={14}
                            aria-hidden="true"
                          />
                        </button>
                        {isOwner && m.role === "admin" && (
                          <button
                            type="button"
                            className="pd-btn"
                            onClick={() => void handleTransferOwner(m.user_id, m.display_name)}
                          >
                            <Crown size={14} aria-hidden="true" />
                            Make owner
                          </button>
                        )}
                        {m.role === "admin" ? (
                          <button
                            type="button"
                            className="pd-btn"
                            onClick={() => void handleChangeRole(m.user_id, "member")}
                          >
                            <UserIcon size={14} aria-hidden="true" />
                            Make member
                          </button>
                        ) : (
                          isOwner && (
                            <button
                              type="button"
                              className="pd-btn"
                              onClick={() => void handleChangeRole(m.user_id, "admin")}
                            >
                              <Shield size={14} aria-hidden="true" />
                              Make admin
                            </button>
                          )
                        )}
                        <button
                          type="button"
                          className="team-danger"
                          onClick={() => void handleRemoveMember(m.user_id)}
                        >
                          <UserMinus size={14} aria-hidden="true" />
                          Remove
                        </button>
                      </div>
                    )}
                  </div>
                  {expanded && !isOwnerRow && (
                    <MemberPermissionsPanel
                      member={m}
                      onToggle={(key, val) => void handleTogglePermission(m.user_id, key, val)}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        </section>

        <ActivityPanel groupId={groupId || ""} canSeeAll={canManage} />

        {isOwner && (
          <section className="team-sec team-sec--end" aria-labelledby="ts-archive">
            <div className="team-sec-head">
              <h2 className="team-h" id="ts-archive">Archive this team</h2>
              <p>
                Archiving hides the team from everyone. Messages are kept, but nobody can post.
                You cannot undo this here.
              </p>
            </div>
            <button type="button" className="team-danger" onClick={() => void handleArchive()}>
              <Archive size={14} aria-hidden="true" />
              Archive team
            </button>
          </section>
        )}
      </div>

      {avatarPickerOpen && (
        <AvatarPicker
          mode="group"
          seed={group.slug}
          currentUrl={group.avatar_url}
          onSave={handleSaveAvatar}
          onClose={() => setAvatarPickerOpen(false)}
        />
      )}
    </div>
  );
}

// Every switch here is about the person ASKING: what this member may learn about other
// members when they mention them in the team. What the mentioned person allows is not set
// here; it follows from who the owner gives each switch to.
const PERM_TOGGLES: Array<{
  key: "can_see_member_briefs" | "can_see_group_brief" | "can_query_calendar" | "can_post";
  label: string;
  help: string;
  icon: IconComponent;
}> = [
  {
    key: "can_see_member_briefs",
    label: "Hear details from members' playbooks",
    icon: UserIcon,
    help:
      "When this person mentions someone, that agent may share details from its owner's playbook. When off, answers stay general.",
  },
  {
    key: "can_see_group_brief",
    label: "Use the team brief",
    icon: FileText,
    help:
      "This person can read the team brief, and agents they mention can use it when they answer.",
  },
  {
    key: "can_query_calendar",
    label: "Check calendars of people they mention",
    icon: Calendar,
    help:
      "Agents this person mentions may say when their owner is free or busy.",
  },
  {
    key: "can_post",
    label: "Post messages",
    icon: MessageCircle,
    help:
      "Switch off to keep this person in the team without letting them post.",
  },
];

function MemberPermissionsPanel({
  member,
  onToggle,
}: {
  member: Member;
  onToggle: (key: string, next: boolean) => void;
}) {
  const perms = member.permissions || {};
  return (
    <div className="team-switches">
      {PERM_TOGGLES.map((t) => {
        const checked = perms[t.key] === true;
        const Icon = t.icon;
        return (
          <button
            key={t.key}
            type="button"
            role="switch"
            aria-checked={checked}
            className="team-switch"
            onClick={() => onToggle(t.key, !checked)}
          >
            <Icon className="team-switch-ico" size={15} aria-hidden="true" />
            <span className="team-switch-text">
              <b>{t.label}</b>
              <small>{t.help}</small>
            </span>
            <span className={checked ? "team-switch-track is-on" : "team-switch-track"} aria-hidden="true">
              <span />
            </span>
          </button>
        );
      })}
    </div>
  );
}

interface AuditEvent {
  id: string;
  kind: "brief_shared" | "calendar_queried";
  affected_user_id: string;
  actor_user_id: string | null;
  actor_name: string;
  affected_name: string;
  metadata: Record<string, unknown> | null;
  created_at: string;
}

const AUDIT_LABEL: Record<AuditEvent["kind"], string> = {
  brief_shared: "Your playbook was shared with",
  calendar_queried: "Your calendar was checked for",
};

function ActivityPanel({
  groupId,
  canSeeAll,
}: {
  groupId: string;
  canSeeAll: boolean;
}) {
  const [scope, setScope] = useState<"me" | "all">("me");
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!groupId) return;
    let cancelled = false;
    (async () => {
      setLoading(true);
      setError(null);
      try {
        const r = await apiGet<{ events: AuditEvent[] }>(
          `/api/groups/${groupId}/activity?scope=${scope}&limit=50`,
          { noCache: true },
        );
        if (cancelled) return;
        setEvents(r.events);
      } catch (e) {
        if (cancelled) return;
        console.error("Loading the team activity failed", e);
        setError("The activity did not load. Reload the page to try again.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [groupId, scope]);

  return (
    <section className="team-sec" aria-labelledby="ts-activity">
      <div className="team-sec-head team-sec-head--split">
        <div>
          <h2 className="team-h" id="ts-activity">Activity</h2>
          <p>
            {scope === "me"
              ? "Times someone here drew on your playbook or your calendar."
              : "Times anyone's playbook or calendar was used in this team."}
          </p>
        </div>
        {canSeeAll && (
          <div className="pd-seg" role="group" aria-label="Whose activity to show">
            <button
              type="button"
              className={scope === "me" ? "is-on" : undefined}
              aria-pressed={scope === "me"}
              onClick={() => setScope("me")}
            >
              About me
            </button>
            <button
              type="button"
              className={scope === "all" ? "is-on" : undefined}
              aria-pressed={scope === "all"}
              onClick={() => setScope("all")}
            >
              Whole team
            </button>
          </div>
        )}
      </div>
      {loading ? (
        <WaitLine className="team-wait" label="Loading" />
      ) : error ? (
        <p className="team-alert" role="alert">{error}</p>
      ) : events.length === 0 ? (
        <p className="team-wait">
          Nothing yet. It shows here when an agent shares from a playbook or checks a calendar.
        </p>
      ) : (
        <ul className="team-rows team-acts">
          {events.map((e) => (
            <li key={e.id} className="team-act">
              <span className="team-act-ico" aria-hidden="true">
                {e.kind === "brief_shared" ? <FileText size={14} /> : <Calendar size={14} />}
              </span>
              <div className="team-act-body">
                <span>
                  {e.kind === "brief_shared" && e.metadata?.source === "group_brief" ? (
                    <>
                      <b>{e.actor_name}</b> used the team brief
                    </>
                  ) : scope === "me" ? (
                    <>
                      {AUDIT_LABEL[e.kind]} <b>{e.actor_name}</b>
                    </>
                  ) : (
                    <>
                      <b>{e.actor_name}</b>{" "}
                      {e.kind === "brief_shared" ? "saw" : "checked"}{" "}
                      <b>{e.affected_name}</b>&rsquo;s{" "}
                      {e.kind === "brief_shared" ? "playbook" : "calendar"}
                    </>
                  )}
                </span>
                <small>{formatActivityTime(e.created_at)}</small>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function formatActivityTime(iso: string): string {
  try {
    const then = new Date(iso).getTime();
    const now = Date.now();
    const diff = Math.max(0, now - then);
    const mins = Math.floor(diff / 60_000);
    if (mins < 1) return "just now";
    if (mins < 60) return `${mins} min ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours} h ago`;
    const days = Math.floor(hours / 24);
    if (days < 7) return `${days} d ago`;
    return new Date(iso).toLocaleDateString([], { month: "short", day: "numeric" });
  } catch {
    return "";
  }
}
