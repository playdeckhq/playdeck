"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  Briefcase,
  CalendarDays,
  Camera,
  Check,
  Copy,
  Globe2,
  MessageCircle,
  Plus,
  QrCode,
  ReceiptText,
  RefreshCw,
  Share2,
  X,
} from "@/components/ui/icons";
import { DotGrid, PageWait } from "@/components/ui/DotGrid";
import { AvatarPicker, Monogram } from "@/components/ui";
import DeleteAccountModal from "@/components/settings/DeleteAccountModal";
import { AgentFacePicker } from "@/components/settings/AgentFacePicker";
import { QrCode as QrCodeImage } from "@/components/QrCode";
import { hashHue, initials, normalizeAvatar } from "@/app/p/[userId]/utils";
import { getSupabase } from "@/lib/supabase";
import { clientOrigin } from "@/lib/origin";
import { useDashboard } from "@/contexts/DashboardContext";
import { apiFailure, authFetch } from "@/lib/api";
import { messageOf } from "@/lib/concordium";
import { CHAIN_UI } from "@/lib/chainUi";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
// The service that matches people. It keeps its own copy of the links so a match can show them.
// Empty when this build has no matching service to copy the links to. The links are still saved on the card.
const MEMORY_API = (process.env.NEXT_PUBLIC_MEMORY_API_URL || "").replace(/\/$/, "");

const BIO_MAX_CHARS = 220;

// One LinkedIn read takes the server from ten seconds to about three minutes. The page looks for the result
// every eight seconds and stops after 22 looks, the same wait the vault page gives it.
const LINKEDIN_LOOK_EVERY_MS = 8000;
const LINKEDIN_LOOKS = 22;
// The server counts a read as real only when the profile carries at least one of these.
const LINKEDIN_PROFILE_PARTS = ["headline", "experience", "education", "skills", "summary"];

type VisibilityKey = "publicProfile" | "calendar" | "chat" | "contact";
type SocialKey = "linkedin" | "twitter" | "instagram" | "telegram" | "website";

interface PersonaProfile {
  avatar_url?: string | null;
  picture?: string | null;
  interests?: string[] | string;
  title?: string | null;
  organization?: string | null;
  location?: string | null;
  visibility?: Partial<Record<VisibilityKey, boolean>>;
  [key: string]: unknown;
}

interface Persona {
  name: string;
  deployed?: boolean;
  agent_id?: string;
  agent_handle?: string | null;
  description: string;
  capabilities?: string[];
  profile?: PersonaProfile;
}

interface LinkedInData {
  present: boolean;
  scraped_at?: string | null;
  raw_profile?: {
    skills?: string[];
    headline?: string;
    [key: string]: unknown;
  } | null;
}

/** What the server says when asked to read LinkedIn again. It answers at once and reads afterwards. */
interface LinkedInReadAnswer {
  status?: "started" | "cached" | "skipped";
  /** "posts_backfill" when only the recent posts are fetched and the profile is left as it is. */
  source?: string;
  scraped_at?: string | null;
}

interface DraftProfile extends Record<SocialKey, string> {
  name: string;
  bio: string;
  title: string;
  organization: string;
  location: string;
  tags: string[];
}

interface Note {
  tone: "ok" | "plain" | "warn" | "fail";
  text: string;
  link?: { href: string; label: string };
}

const OPEN_VAULT = { href: "/dashboard/vault", label: "Open your vault" };

const SOCIAL_FIELDS: { key: SocialKey; label: string; placeholder: string }[] = [
  { key: "linkedin", label: "LinkedIn", placeholder: "https://linkedin.com/in/you" },
  { key: "twitter", label: "Twitter / X", placeholder: "@handle or link" },
  { key: "instagram", label: "Instagram", placeholder: "@handle" },
  { key: "telegram", label: "Telegram", placeholder: "@handle" },
  { key: "website", label: "Website", placeholder: "https://…" },
];

// One row for each switch the public card obeys. "contact" stays in the stored shape so an older saved
// value is kept, but it has no row: the card never shows an email or a phone number.
const VISIBILITY_ROWS: { key: VisibilityKey; label: string }[] = [
  { key: "publicProfile", label: "See your title and bio" },
  { key: "chat", label: "Start a conversation with your agent" },
  { key: "calendar", label: "Ask your agent for a call" },
];

const EMPTY_DRAFT: DraftProfile = {
  name: "",
  bio: "",
  title: "",
  organization: "",
  location: "",
  tags: [],
  linkedin: "",
  twitter: "",
  instagram: "",
  telegram: "",
  website: "",
};

// What a new card allows before its owner has chosen anything.
const DEFAULT_VISIBILITY: Record<VisibilityKey, boolean> = {
  publicProfile: true,
  calendar: true,
  chat: true,
  contact: false,
};

function intoTags(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === "string") {
    return v.split(",").map((x) => x.trim()).filter(Boolean);
  }
  return [];
}

function draftFrom(persona: Persona): DraftProfile {
  const profile = persona.profile || {};
  return {
    name: persona.name ?? "",
    bio: persona.description ?? "",
    title: String(profile.title || ""),
    organization: String(profile.organization || ""),
    location: String(profile.location || ""),
    tags: intoTags(profile.interests),
    linkedin: String(profile.linkedin || ""),
    twitter: String(profile.twitter || ""),
    instagram: String(profile.instagram || ""),
    telegram: String(profile.telegram || ""),
    website: String(profile.website || ""),
  };
}

// A persona made before these choices existed has none stored, so each missing one takes the default.
function visibilityFrom(persona: Persona): Record<VisibilityKey, boolean> {
  const stored = persona.profile?.visibility || {};
  return {
    publicProfile: stored.publicProfile ?? DEFAULT_VISIBILITY.publicProfile,
    calendar: stored.calendar ?? DEFAULT_VISIBILITY.calendar,
    chat: stored.chat ?? DEFAULT_VISIBILITY.chat,
    contact: stored.contact ?? DEFAULT_VISIBILITY.contact,
  };
}

// Tags the card gets by itself. The first LinkedIn skill stands in while there is no title or company.
function autoTagsFrom(draft: DraftProfile, skills: string[]): { kind: string; label: string }[] {
  const tags: { kind: string; label: string }[] = [];
  const work = [draft.title, draft.organization].filter(Boolean).join(" at ");
  if (work) tags.push({ kind: "Work", label: work });
  else if (skills[0]) tags.push({ kind: "Work", label: skills[0] });
  if (draft.location) tags.push({ kind: "Based in", label: draft.location });
  return tags;
}

async function sessionToken(): Promise<string | undefined> {
  const {
    data: { session },
  } = await getSupabase().auth.getSession();
  return session?.access_token;
}

async function readLinkedin(token: string | undefined): Promise<LinkedInData | null> {
  if (!token) return null;
  const res = await fetch(`${API}/api/linkedin/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`LinkedIn read answered ${res.status}`);
  return (await res.json()) as LinkedInData;
}

/** Looks for a LinkedIn read newer than `since`. Null when none arrived in time, or the page was left. */
async function waitForLinkedinRead(
  since: string | null | undefined,
  stillOnPage: () => boolean,
): Promise<LinkedInData | null> {
  for (let look = 0; look < LINKEDIN_LOOKS; look++) {
    await new Promise((resolve) => window.setTimeout(resolve, LINKEDIN_LOOK_EVERY_MS));
    if (!stillOnPage()) return null;
    try {
      const data = await readLinkedin(await sessionToken());
      const profile = data?.raw_profile || {};
      const isReal = LINKEDIN_PROFILE_PARTS.some((part) => part in profile);
      if (data?.present && isReal && data.scraped_at && data.scraped_at !== since) return data;
    } catch (err) {
      // One look that fails does not end the wait. The next one may get through.
      console.error("looking for the new LinkedIn read failed", err);
    }
  }
  return null;
}

function plainDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
}

async function readCard(userId: string): Promise<{ persona: Persona | null; linkedin: LinkedInData | null }> {
  const token = await sessionToken();
  const [personaRes, linkedin] = await Promise.all([
    authFetch(`${API}/api/persona/${userId}/status`),
    // LinkedIn only lends a tag, so the editor still opens when this read fails.
    readLinkedin(token).catch((err: unknown) => {
      console.error("reading the LinkedIn profile failed", err);
      return null;
    }),
  ]);
  if (!personaRes.ok) throw new Error(`replica status answered ${personaRes.status}`);
  const status = (await personaRes.json()) as Persona;
  return { persona: status.deployed ? status : null, linkedin };
}

async function putProfile(userId: string, token: string | undefined, body: unknown): Promise<Persona> {
  const res = await authFetch(`${API}/api/persona/${userId}/profile`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`profile save answered ${res.status}: ${await res.text()}`);
  return (await res.json()) as Persona;
}

async function mirrorLinks(token: string | undefined, links: Record<SocialKey, string>): Promise<boolean> {
  if (!MEMORY_API) return true;
  try {
    const res = await fetch(`${MEMORY_API}/me/social-links`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(links),
    });
    if (!res.ok) throw new Error(`answered ${res.status}`);
    return true;
  } catch (err) {
    console.error("copying the links to the matching service failed", err);
    return false;
  }
}

export default function YouPage() {
  const { user } = useDashboard();
  const userId = user?.id;

  const [persona, setPersona] = useState<Persona | null>(null);
  const [linkedin, setLinkedin] = useState<LinkedInData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [draft, setDraft] = useState<DraftProfile>(EMPTY_DRAFT);
  const [visibility, setVisibility] = useState<Record<VisibilityKey, boolean>>(DEFAULT_VISIBILITY);
  const [tagInput, setTagInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveNote, setSaveNote] = useState<Note | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNote, setRefreshNote] = useState<Note | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [accountNote, setAccountNote] = useState<string | null>(null);
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  const [copiedBy, setCopiedBy] = useState<"copy" | "share" | null>(null);
  const [shareNote, setShareNote] = useState<string | null>(null);
  const [qrOpen, setQrOpen] = useState(false);

  // The wait for a LinkedIn read lasts minutes. It stops looking once the person has left this page.
  const onPage = useRef(true);
  useEffect(() => {
    onPage.current = true;
    return () => {
      onPage.current = false;
    };
  }, []);

  useEffect(() => {
    if (!userId) return;
    let stale = false;
    readCard(userId)
      .then((card) => {
        if (stale) return;
        if (card.persona) {
          setPersona(card.persona);
          setDraft(draftFrom(card.persona));
          setVisibility(visibilityFrom(card.persona));
        }
        if (card.linkedin) setLinkedin(card.linkedin);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (stale) return;
        console.error("loading the card editor failed", err);
        setLoadFailed(true);
        setLoading(false);
      });
    return () => {
      stale = true;
    };
  }, [userId, loadAttempt]);

  const retryLoad = () => {
    setLoadFailed(false);
    setLoading(true);
    setLoadAttempt((attempt) => attempt + 1);
  };

  const editDraft = (patch: Partial<DraftProfile>) => {
    setDraft((current) => ({ ...current, ...patch }));
    // A failed save stays on screen until the next try. "Saved" stops being true once something changes.
    setSaveNote((note) => (note?.tone === "fail" ? note : null));
  };

  const toggleVisibility = (key: VisibilityKey) => {
    setVisibility((current) => ({ ...current, [key]: !current[key] }));
    setSaveNote((note) => (note?.tone === "fail" ? note : null));
  };

  const commitTag = () => {
    const tag = tagInput.trim();
    if (!tag) return;
    editDraft({ tags: draft.tags.includes(tag) ? draft.tags : [...draft.tags, tag] });
    setTagInput("");
  };

  const removeTag = (tag: string) => {
    editDraft({ tags: draft.tags.filter((t) => t !== tag) });
  };

  const publicPath = userId ? `/p/${userId}` : "#";
  const publicHref = userId ? new URL(publicPath, clientOrigin()).toString() : "";
  // The whole address is shown, and cut with an ellipsis in CSS when it is long, so the text never
  // differs from where the link goes.
  const publicDisplay = userId ? `${new URL(clientOrigin()).host}${publicPath}` : "";

  const copyLink = async (by: "copy" | "share") => {
    if (!publicHref) return;
    setShareNote(null);
    try {
      await navigator.clipboard.writeText(publicHref);
      setCopiedBy(by);
      window.setTimeout(() => setCopiedBy(null), 1800);
    } catch (err) {
      console.error("copying the card link failed", err);
      setShareNote("That did not copy. Open your card and copy its address from the browser.");
    }
  };

  const shareCard = async () => {
    if (!publicHref) return;
    if (!navigator.share) {
      await copyLink("share");
      return;
    }
    setShareNote(null);
    try {
      await navigator.share({ url: publicHref, title: `${draft.name || "My"} agent card` });
    } catch (err) {
      // Closing the device's share menu rejects with AbortError. That is a choice, not a failure.
      if (err instanceof DOMException && err.name === "AbortError") return;
      console.error("sharing the card failed", err);
      setShareNote("That did not share. Copy the link instead.");
    }
  };

  const saveAvatar = async (dataUri: string) => {
    // A failure is left to throw: the picker logs it and tells the person the photo did not save.
    if (!userId) throw new Error("no signed-in user to save the photo for");
    const next = await putProfile(userId, await sessionToken(), {
      profile: { ...(persona?.profile || {}), avatar_url: dataUri },
    });
    // Only the photo changed, so the form keeps whatever is typed and not saved yet.
    setPersona(next);
  };

  const save = async () => {
    if (!userId) return;
    if (!draft.name.trim()) {
      setSaveNote({ tone: "fail", text: "Add a name first. Your card needs one." });
      return;
    }
    setSaving(true);
    setSaveNote(null);
    const links: Record<SocialKey, string> = {
      linkedin: draft.linkedin.trim(),
      twitter: draft.twitter.trim(),
      instagram: draft.instagram.trim(),
      telegram: draft.telegram.trim(),
      website: draft.website.trim(),
    };
    try {
      const token = await sessionToken();
      const next = await putProfile(userId, token, {
        name: draft.name.trim(),
        description: draft.bio.trim(),
        profile: {
          ...(persona?.profile || {}),
          title: draft.title.trim(),
          organization: draft.organization.trim(),
          location: draft.location.trim(),
          interests: draft.tags,
          visibility,
          ...links,
        },
      });
      setPersona(next);
      setDraft(draftFrom(next));
      setVisibility(visibilityFrom(next));
      // The card is saved by now. A miss here only costs the links shown beside a match, so it is a
      // warning, not a failed save.
      if (await mirrorLinks(token, links)) {
        setSaveNote({ tone: "ok", text: "Saved" });
        window.setTimeout(() => setSaveNote((note) => (note?.tone === "ok" ? null : note)), 2200);
      } else {
        setSaveNote({
          tone: "warn",
          text: "Your card is saved. Your links did not reach the people you are matched with, so save again in a moment.",
        });
      }
    } catch (err) {
      console.error("saving the card failed", err);
      setSaveNote({ tone: "fail", text: "That did not save. Try again." });
    } finally {
      setSaving(false);
    }
  };

  const refreshFromLinkedin = async () => {
    if (!userId) return;
    setRefreshing(true);
    setRefreshNote(null);
    try {
      const token = await sessionToken();
      if (!token) {
        setRefreshNote({ tone: "fail", text: "Sign in again, then refresh from LinkedIn." });
        return;
      }
      const res = await fetch(`${API}/api/linkedin/scrape`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.status === 503) {
        setRefreshNote({ tone: "plain", text: "Reading LinkedIn profiles is not switched on here yet, so nothing changed." });
        return;
      }
      if (!res.ok) throw new Error(`LinkedIn refresh answered ${res.status}: ${await res.text()}`);
      const answer = (await res.json()) as LinkedInReadAnswer;

      if (answer.status === "skipped") {
        setRefreshNote({
          tone: "plain",
          text: "No LinkedIn profile link is saved for you yet, so there was nothing to read. Add your link in your vault first.",
          link: OPEN_VAULT,
        });
        return;
      }
      if (answer.status === "cached") {
        const readOn = plainDate(answer.scraped_at);
        setRefreshNote({
          tone: "plain",
          text: `Your LinkedIn profile was already read${readOn ? ` on ${readOn}` : ""}, so nothing new was fetched. You can ask for a fresh read in your vault.`,
          link: OPEN_VAULT,
        });
        return;
      }
      if (answer.status !== "started") {
        throw new Error(`LinkedIn refresh answered something unknown: ${JSON.stringify(answer)}`);
      }
      if (answer.source === "posts_backfill") {
        setRefreshNote({
          tone: "plain",
          text: "Your LinkedIn profile was already read. Your recent posts are being read now, and that changes nothing on this page.",
        });
        return;
      }

      setRefreshNote({ tone: "plain", text: "Reading your LinkedIn profile. This can take a few minutes." });
      const fresh = await waitForLinkedinRead(linkedin?.scraped_at, () => onPage.current);
      if (!onPage.current) return;
      if (fresh) {
        // Only the LinkedIn details are replaced. What is typed in the form and not saved yet stays.
        setLinkedin(fresh);
        setRefreshNote({ tone: "ok", text: "Refreshed from LinkedIn." });
        window.setTimeout(() => setRefreshNote((note) => (note?.tone === "ok" ? null : note)), 3000);
      } else {
        setRefreshNote({
          tone: "warn",
          text: "LinkedIn has not answered yet, so nothing has changed. Look again in a few minutes.",
        });
      }
    } catch (err) {
      console.error("refreshing from LinkedIn failed", err);
      setRefreshNote({ tone: "fail", text: "LinkedIn did not refresh. Try again in a moment." });
    } finally {
      setRefreshing(false);
    }
  };

  const deleteAccount = async () => {
    if (!userId) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await authFetch(`${API}/api/persona/${userId}/account`, {
        method: "DELETE",
      });
      if (!res.ok) throw await apiFailure(res);
      try {
        const { error } = await getSupabase().auth.signOut();
        if (error) console.error("Sign out failed:", error.message);
      } catch (err) {
        console.error("Sign out failed:", err);
      }
      window.location.assign(`${clientOrigin()}/`);
    } catch (e) {
      console.error("deleting the account failed", e);
      // The API says in plain words when nothing was deleted, and that is what the owner should read.
      setDeleteError(messageOf(e));
      setDeleting(false);
    }
  };

  const downloadData = async () => {
    if (!userId) return;
    setAccountNote(null);
    try {
      const token = await sessionToken();
      const res = await fetch(`${API}/api/persona/${userId}/export`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) throw new Error(`export answered ${res.status}: ${await res.text()}`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "playdeck-data.json";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error("downloading the account data failed", err);
      setAccountNote("Your data did not download. Try again.");
    }
  };

  if (loading) {
    return (
      <div className="you-page">
        <PageWait label="Loading your card" />
      </div>
    );
  }

  if (loadFailed) {
    return (
      <div className="you-page">
        <div className="you-none" role="alert">
          <b>Your card did not load.</b>
          <p>Check your connection, then try again.</p>
          <button type="button" className="pd-btn" onClick={retryLoad}>
            Try again
          </button>
        </div>
      </div>
    );
  }

  if (!persona || !userId) {
    return (
      <div className="you-page">
        <div className="you-none">
          <b>You do not have an agent yet.</b>
          <p>Finish setting up, then come back here to edit the card people see.</p>
        </div>
      </div>
    );
  }

  const skills = linkedin?.raw_profile?.skills ?? [];
  const autoTags = autoTagsFrom(draft, skills);
  const tagCount = autoTags.length + draft.tags.length;

  // The same order the public card's server uses, so both pictures on this page are the one others see.
  const signInPhoto: unknown = user?.user_metadata?.avatar_url;
  const avatarUrl =
    persona.profile?.avatar_url ||
    persona.profile?.picture ||
    (typeof signInPhoto === "string" ? signInPhoto : null);
  const hueSeed = persona.agent_id || draft.name;

  return (
    <div className="you-page">
      <div className="you-body">
        <div className="you-share">
          <a
            className="you-share-link"
            href={publicPath}
            target="_blank"
            rel="noopener noreferrer"
            title="Open your card in a new tab"
          >
            <Globe2 size={15} aria-hidden />
            <span>{publicDisplay}</span>
          </a>
          <button type="button" className="pd-btn" onClick={() => void copyLink("copy")}>
            {copiedBy === "copy" ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
            {copiedBy === "copy" ? "Copied" : "Copy link"}
          </button>
          <button type="button" className="pd-btn" onClick={() => setQrOpen(true)}>
            <QrCode size={14} aria-hidden />
            Show QR
          </button>
          <button type="button" className="pd-btn" onClick={() => void shareCard()}>
            <Share2 size={14} aria-hidden />
            {copiedBy === "share" ? "Link copied" : "Share card"}
          </button>
          {/* While the QR dialog is open it shows this line itself, and one alert is enough. */}
          {shareNote && !qrOpen && (
            <p className="you-line you-line--fail" role="alert">
              {shareNote}
            </p>
          )}
        </div>

        <div className="you-grid">
          <div className="you-form">
            <section className="you-sec">
              <h2 className="you-h">About you</h2>
              <div className="you-photo">
                <PersonAvatar className="you-avatar" src={avatarUrl} name={draft.name} hueSeed={hueSeed} />
                <div>
                  <button type="button" className="pd-btn" onClick={() => setAvatarPickerOpen(true)}>
                    <Camera size={14} aria-hidden />
                    Change picture
                  </button>
                  <p className="you-sub">Shown at the top of your card.</p>
                </div>
              </div>
              {user?.id && <AgentFacePicker userId={user.id} />}
              <div className="you-fields">
                <TextField
                  wide
                  label="Name"
                  value={draft.name}
                  onChange={(name) => editDraft({ name })}
                  placeholder="Your name"
                  disabled={saving}
                />
                <TextField
                  wide
                  label="Title"
                  value={draft.title}
                  onChange={(title) => editDraft({ title })}
                  placeholder="Your role or headline"
                  disabled={saving}
                />
                <TextField
                  label="Company"
                  value={draft.organization}
                  onChange={(organization) => editDraft({ organization })}
                  placeholder="Where you work"
                  disabled={saving}
                />
                <TextField
                  label="Location"
                  value={draft.location}
                  onChange={(location) => editDraft({ location })}
                  placeholder="City or country"
                  disabled={saving}
                />
                <div className="you-field you-field--wide">
                  <label className="you-label" htmlFor="you-bio">
                    Bio
                  </label>
                  <textarea
                    id="you-bio"
                    className="you-textarea"
                    value={draft.bio}
                    onChange={(e) => editDraft({ bio: e.target.value })}
                    placeholder="A line or two about what you do."
                    rows={3}
                    maxLength={BIO_MAX_CHARS}
                    disabled={saving}
                    aria-describedby="you-bio-foot"
                  />
                  <p className="you-field-foot" id="you-bio-foot">
                    <span>Shown on your card.</span>
                    <span>
                      {draft.bio.length}/{BIO_MAX_CHARS}
                    </span>
                  </p>
                </div>
              </div>
            </section>

            <section className="you-sec">
              <div>
                <h2 className="you-h">Links</h2>
                <p className="you-sub">
                  Shared with the people you are matched with on Playdeck, so they can reach you.
                </p>
              </div>
              <div className="you-fields">
                {SOCIAL_FIELDS.map((field) => (
                  <TextField
                    key={field.key}
                    label={field.label}
                    value={draft[field.key]}
                    onChange={(value) => editDraft({ [field.key]: value })}
                    placeholder={field.placeholder}
                    disabled={saving}
                  />
                ))}
              </div>
            </section>

            <section className="you-sec">
              <div>
                <h2 className="you-h">What visitors can do</h2>
                <p className="you-sub">
                  This is for people who open your card or scan its code. A change applies when you save.
                  A call is asked for in a conversation, so it needs conversations on.
                </p>
              </div>
              <ul className="you-switches">
                {VISIBILITY_ROWS.map((row) => (
                  <li key={row.key}>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={visibility[row.key]}
                      className="you-switch"
                      onClick={() => toggleVisibility(row.key)}
                      disabled={row.key === "calendar" && !visibility.chat}
                    >
                      <span>{row.label}</span>
                      <span
                        className={visibility[row.key] ? "you-switch-track is-on" : "you-switch-track"}
                        aria-hidden="true"
                      >
                        <span />
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>

            <section className="you-sec">
              <div className="you-sec-head">
                <div>
                  <h2 className="you-h">
                    Tags <span className="you-count">{tagCount}</span>
                  </h2>
                  <p className="you-sub">
                    What your agent says about you first. Your title, company and location become tags by
                    themselves. Add your own too.
                  </p>
                </div>
                <button
                  type="button"
                  className="pd-btn"
                  onClick={() => void refreshFromLinkedin()}
                  disabled={refreshing}
                >
                  {refreshing ? <DotGrid /> : <RefreshCw size={14} aria-hidden />}
                  {refreshing ? "Refreshing…" : "Refresh from LinkedIn"}
                </button>
              </div>
              {refreshNote && <NoteLine note={refreshNote} />}
              <div className="you-tags">
                {autoTags.map((tag) => (
                  <span key={tag.kind} className="you-tag you-tag--auto" title="Added by itself from your details">
                    <i>{tag.kind}</i>
                    {tag.label}
                  </span>
                ))}
                {draft.tags.map((tag) => (
                  <button
                    type="button"
                    key={tag}
                    className="you-tag"
                    onClick={() => removeTag(tag)}
                    aria-label={`Remove the tag ${tag}`}
                    title="Remove"
                  >
                    {tag}
                    <X size={12} aria-hidden />
                  </button>
                ))}
                <label className="pd-field you-tag-add">
                  <Plus size={13} aria-hidden />
                  <input
                    value={tagInput}
                    onChange={(e) => setTagInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === ",") {
                        e.preventDefault();
                        commitTag();
                      }
                    }}
                    onBlur={commitTag}
                    placeholder="Add a tag"
                    aria-label="Add a tag"
                    disabled={saving}
                  />
                </label>
              </div>
            </section>

            <div className="you-save">
              <button type="button" className="pd-btn pd-btn--primary" onClick={() => void save()} disabled={saving}>
                {saving ? "Saving…" : "Save changes"}
              </button>
              {saveNote?.tone === "ok" ? (
                <span className="pd-pill pd-pill--ok" role="status">
                  {saveNote.text}
                </span>
              ) : (
                saveNote && <NoteLine note={saveNote} />
              )}
            </div>
          </div>

          <aside className="you-side" aria-label="Public preview">
            <div className="you-side-head">
              <h2 className="you-h">Public preview</h2>
              <span className="pd-pill pd-pill--ok">Live</span>
            </div>
            <CardPreview
              name={draft.name}
              role={
                visibility.publicProfile
                  ? [draft.title.trim(), draft.organization.trim()].filter(Boolean).join(" · ")
                  : ""
              }
              bio={visibility.publicProfile ? draft.bio.trim() : ""}
              avatarUrl={avatarUrl}
              hueSeed={hueSeed}
              takesConversations={visibility.chat}
              showBooking={visibility.chat && visibility.calendar}
            />
            <p className="you-sub">
              This is a picture of your card, so its buttons do nothing here. Other people see your changes
              after you save.
            </p>
          </aside>
        </div>

        <section className="you-sec">
          <h2 className="you-h">Receipts and account</h2>
          <ul className="you-rows">
            <li className="you-row">
              <div className="you-row-words">
                <b>What your agent did</b>
                <span>
                  {CHAIN_UI
                    ? "Every call it took, every answer you gave, and each thing it sent, booked, posted or paid for is written down. Each entry is chained to the one before it and anchored on Concordium."
                    : "Every call it took, every answer you gave, and each thing it sent, booked or posted is written down. Each entry is tied to the one before it."}
                </span>
              </div>
              <Link className="pd-btn" href="/dashboard/receipts">
                <ReceiptText size={14} aria-hidden />
                Open your receipts
              </Link>
            </li>
            <li className="you-row">
              <div className="you-row-words">
                <b>Your data</b>
                <span>Download a copy of your data as a file.</span>
              </div>
              <button type="button" className="pd-btn" onClick={() => void downloadData()}>
                Download my data
              </button>
            </li>
            <li className="you-row">
              <div className="you-row-words">
                <b>Delete account</b>
                <span>
                  Deleting removes your agent, what it remembers, your conversations, the apps you connected
                  and your receipts. It cannot be undone. <Link href="/data-deletion">What stays, and why</Link>
                </span>
              </div>
              <button type="button" className="pd-btn you-btn-danger" onClick={() => setDeleteOpen(true)}>
                Delete account
              </button>
            </li>
          </ul>
          {accountNote && (
            <p className="you-line you-line--fail" role="alert">
              {accountNote}
            </p>
          )}
        </section>
      </div>

      {qrOpen && (
        <div
          className="you-qr"
          role="dialog"
          aria-modal="true"
          aria-label="Your card as a QR code"
          onClick={(e) => {
            if (e.target === e.currentTarget) setQrOpen(false);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") setQrOpen(false);
          }}
        >
          <div className="you-qr-box">
            <button
              type="button"
              className="pd-btn pd-btn--icon you-qr-close"
              onClick={() => setQrOpen(false)}
              aria-label="Close"
              autoFocus
            >
              <X size={16} aria-hidden />
            </button>
            <h2 className="pd-h">Scan to open your card</h2>
            <p className="you-qr-address">{publicDisplay}</p>
            <div className="you-qr-code">
              {/* A scanner needs dark squares on white, so the code keeps these two colours in both themes. */}
              <QrCodeImage value={publicHref} size={220} dark="#101114" light="#ffffff" />
            </div>
            <button type="button" className="pd-btn pd-btn--primary" onClick={() => void copyLink("copy")}>
              {copiedBy === "copy" ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
              {copiedBy === "copy" ? "Copied" : "Copy link"}
            </button>
            {shareNote && (
              <p className="you-line you-line--fail" role="alert">
                {shareNote}
              </p>
            )}
          </div>
        </div>
      )}

      {deleteOpen && (
        <DeleteAccountModal
          personaName={persona.name ?? "your account"}
          deleting={deleting}
          error={deleteError}
          onCancel={() => {
            if (!deleting) {
              setDeleteOpen(false);
              setDeleteError(null);
            }
          }}
          onConfirm={deleteAccount}
        />
      )}

      {avatarPickerOpen && (
        <AvatarPicker
          mode="persona"
          seed={persona.name ?? user?.email?.split("@")[0] ?? "persona"}
          currentUrl={persona.profile?.avatar_url}
          onSave={saveAvatar}
          onClose={() => setAvatarPickerOpen(false)}
        />
      )}
    </div>
  );
}

function TextField({
  label,
  value,
  onChange,
  placeholder,
  disabled,
  wide = false,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  disabled: boolean;
  wide?: boolean;
}) {
  return (
    <label className={wide ? "you-field you-field--wide" : "you-field"}>
      <span className="you-label">{label}</span>
      <span className="pd-field">
        <input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          disabled={disabled}
        />
      </span>
    </label>
  );
}

function NoteLine({ note }: { note: Note }) {
  return (
    <p className={`you-line you-line--${note.tone}`} role={note.tone === "fail" ? "alert" : "status"}>
      {note.text}
      {note.link && (
        <Link className="you-line-link" href={note.link.href}>
          {note.link.label}
        </Link>
      )}
    </p>
  );
}

/**
 * The public card drawn with its own classes, so a change to that page's look shows here too. It is a
 * picture: nothing in it can be pressed or reached with the keyboard.
 */
function CardPreview({
  name,
  role,
  bio,
  avatarUrl,
  hueSeed,
  takesConversations,
  showBooking,
}: {
  name: string;
  role: string;
  bio: string;
  avatarUrl?: string | null;
  hueSeed: string;
  takesConversations: boolean;
  showBooking: boolean;
}) {
  const shownName = name.trim() || "Your name";
  const firstName = name.trim().split(/\s+/)[0] || "this person";

  return (
    <div className="you-preview">
      <div className="you-card" role="img" aria-label={`A picture of the public card for ${shownName}`}>
        <div className="card-col">
          <div className="card-top">
            <span className="card-brand">
              <Monogram size="sm" />
              <span className="card-wordmark">
                play<b>deck</b>
              </span>
            </span>
          </div>
          <div className="card-person">
            <PersonAvatar className="card-avatar" src={avatarUrl} name={name} hueSeed={hueSeed} />
            <p className="card-name">{shownName}</p>
            {role && <p className="card-role">{role}</p>}
            {bio && <p className="card-bio">{bio}</p>}
          </div>
          {takesConversations ? (
            <div className="card-actions">
              <span className="card-btn card-btn--main">Talk to {firstName}&rsquo;s agent</span>
              <ul className="card-rows">
                {showBooking && (
                  <li>
                    <span className="card-row">
                      <span className="card-ico">
                        <CalendarDays size={16} strokeWidth={2} />
                      </span>
                      Book a call
                    </span>
                  </li>
                )}
                <li>
                  <span className="card-row">
                    <span className="card-ico card-ico--sky">
                      <MessageCircle size={16} strokeWidth={2} />
                    </span>
                    Send a message
                  </span>
                </li>
                <li>
                  <span className="card-row">
                    <span className="card-ico card-ico--coral">
                      <Briefcase size={16} strokeWidth={2} />
                    </span>
                    Ask about their work
                  </span>
                </li>
              </ul>
            </div>
          ) : (
            <p className="card-closed">{firstName} is not taking conversations from this card.</p>
          )}
        </div>
      </div>
    </div>
  );
}

function PersonAvatar({
  className,
  src,
  name,
  hueSeed,
}: {
  className: string;
  src?: string | null;
  name: string;
  hueSeed: string;
}) {
  // Remembered by address, so a photo picked after a broken one is still tried.
  const [brokenSrc, setBrokenSrc] = useState<string | null>(null);
  const normalized = normalizeAvatar(src);
  const imageSrc = normalized && normalized !== brokenSrc ? normalized : null;
  const hue = hashHue(hueSeed || name);

  return (
    <span
      className={className}
      style={
        imageSrc
          ? undefined
          : { background: `linear-gradient(135deg, hsl(${hue} 55% 72%), hsl(${(hue + 34) % 360} 58% 56%))` }
      }
    >
      {imageSrc ? (
        <img src={imageSrc} alt="" referrerPolicy="no-referrer" onError={() => setBrokenSrc(imageSrc)} />
      ) : (
        <span>{initials(name)}</span>
      )}
    </span>
  );
}
