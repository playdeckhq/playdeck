"use client";

import { type ReactNode, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import PersonaCardForm, { type PersonaDraft } from "@/components/settings/PersonaCardForm";
import { FaceMaker } from "@/components/ui";
import { useDashboard } from "@/contexts/DashboardContext";
import { apiFailure, authFetch } from "@/lib/api";
import { stepToPath } from "@/lib/onboarding";
import { getSupabase } from "@/lib/supabase";
import "./you.css";

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

// The fast LinkedIn read (profile only, no posts) usually lands within a few seconds. After this many tries
// the form is left as the person typed it.
const POLL_INTERVAL_MS = 2500;
const POLL_MAX_ATTEMPTS = 10;

const REAL_DATA_KEYS = ["headline", "experience", "education", "skills", "summary"] as const;

// An example of what to write, shown in the empty bio box and, muted, in the preview until the person writes
// their own. The sample interests go with it.
const BIO_SAMPLE = "Runs partnerships at a small logistics company. Closing three pilots before January.";
const BIO_EXAMPLE = `e.g. ${BIO_SAMPLE}`;
const TAG_SAMPLES = ["Partnerships", "Logistics"];

function hasRealLinkedinData(rawProfile: Record<string, unknown>): boolean {
  return REAL_DATA_KEYS.some((k) => Boolean(rawProfile[k]));
}

// Skills come back as either plain strings or {name, positions} objects depending on the reader's version.
function extractSkills(rawProfile: Record<string, unknown>): string[] {
  const skills = rawProfile.skills;
  if (!Array.isArray(skills)) return [];
  return skills
    .map((s) => (typeof s === "string" ? s : (s as { name?: string })?.name))
    .filter((s): s is string => Boolean(s && s.trim()))
    .slice(0, 8);
}

// The reader has named the photo field differently across versions, so each known name is tried.
function extractPhoto(rawProfile: Record<string, unknown>): string | undefined {
  return (
    (rawProfile.photo as string | undefined) ||
    (rawProfile.profilePicture as string | undefined) ||
    (rawProfile.profilePictureUrl as string | undefined) ||
    (rawProfile.avatarUrl as string | undefined) ||
    undefined
  );
}

function extractName(rawProfile: Record<string, unknown>): string | undefined {
  const first = (rawProfile.firstName as string | undefined) || "";
  const last = (rawProfile.lastName as string | undefined) || "";
  const full = `${first} ${last}`.trim();
  return full || undefined;
}

// Pasted profile links usually carry tracking parameters (?trk=…), so the address is parsed rather than
// matched whole. Mirrors the API's _normalize_linkedin_url.
function normalizeLinkedInUrl(raw: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== "linkedin.com" && !host.endsWith(".linkedin.com")) return null;
  const parts = parsed.pathname.split("/").filter(Boolean);
  if (parts.length !== 2 || parts[0].toLowerCase() !== "in" || !parts[1]) return null;
  return `https://www.linkedin.com/in/${parts[1]}`;
}

interface Prefill {
  name: string;
  avatar: string | undefined;
  bio: string;
  tags: string[];
  linkedinUrl: string;
}

type LinkedInState = "closed" | "open" | "reading" | "filled" | "failed";

export default function YouStep() {
  const router = useRouter();
  const { user, refreshOnboarding } = useDashboard();

  const oauthName = useMemo(() => {
    // Someone who came with a wallet or a passkey came with no name. What their user is called until they say
    // otherwise is a shortened address or a made-up one, which is nobody's name, so the field starts empty.
    if (user?.app_metadata?.concordium_account || user?.app_metadata?.signed_up_with === "passkey") return "";
    const meta = user?.user_metadata as Record<string, string> | null;
    return meta?.full_name || meta?.name || user?.email?.split("@")[0] || "";
  }, [user]);
  const oauthAvatar = (user?.user_metadata as Record<string, string> | null)?.avatar_url;

  const [prefill, setPrefill] = useState<Prefill>(() => ({
    name: oauthName,
    avatar: oauthAvatar,
    bio: "",
    tags: [],
    linkedinUrl: "",
  }));
  // The picture the face maker shows: the person's photo if they chose it, otherwise the face they built.
  const [face, setFace] = useState("");
  // What the form holds right now, for the preview beside it.
  const [draft, setDraft] = useState<PersonaDraft>(() => ({
    name: prefill.name,
    bio: prefill.bio,
    tags: prefill.tags,
  }));

  // Filling the card from LinkedIn is offered only where this server can read a public profile.
  const [canReadLinkedIn, setCanReadLinkedIn] = useState(false);
  const [linkedIn, setLinkedIn] = useState<LinkedInState>("closed");
  const [linkedInUrl, setLinkedInUrl] = useState("");
  const [linkedInError, setLinkedInError] = useState("");

  useEffect(() => {
    let cancelled = false;
    authFetch(`${API_BASE}/api/connections/`)
      .then(async (res) => {
        if (!res.ok) return;
        const data = await res.json();
        if (!cancelled) setCanReadLinkedIn(data?.set_up?.linkedin_profile === true);
      })
      .catch((err: unknown) => console.warn("[onboarding] could not ask which apps are set up", err));
    return () => {
      cancelled = true;
    };
  }, []);

  const fillFromLinkedIn = async () => {
    const profileUrl = normalizeLinkedInUrl(linkedInUrl);
    if (!profileUrl) {
      setLinkedInError("That is not a profile link. It looks like https://www.linkedin.com/in/your-name.");
      return;
    }
    setLinkedInError("");
    setLinkedIn("reading");
    try {
      const params = `?profile_url=${encodeURIComponent(profileUrl)}&fast=true`;
      const started = await authFetch(`${API_BASE}/api/linkedin/scrape${params}`, { method: "POST" });
      if (!started.ok) throw await apiFailure(started);

      for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt++) {
        await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
        const res = await authFetch(`${API_BASE}/api/linkedin/me`);
        if (!res.ok) continue;
        const data = await res.json();
        const raw = (data?.raw_profile || {}) as Record<string, unknown>;
        if (!data?.present || !hasRealLinkedinData(raw)) continue;
        setPrefill((p) => ({
          name: extractName(raw) || p.name,
          avatar: extractPhoto(raw) || p.avatar,
          bio: (raw.summary as string) || (raw.headline as string) || p.bio,
          tags: extractSkills(raw).length > 0 ? extractSkills(raw) : p.tags,
          linkedinUrl: profileUrl,
        }));
        setLinkedIn("filled");
        return;
      }
      setLinkedIn("failed");
    } catch (err) {
      console.warn("[onboarding] reading LinkedIn failed", err);
      setLinkedIn("failed");
    }
  };

  const handleSave = async ({
    name,
    bio,
    tags,
    socials,
  }: {
    name: string;
    bio: string;
    tags: string[];
    socials?: { linkedin: string; instagram: string; telegram: string };
  }) => {
    if (!user) return;
    const res = await authFetch(`${API_BASE}/api/persona/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_id: user.id,
        name,
        description: bio || "No bio yet.",
        capabilities: tags.length > 0 ? tags : ["general"],
        price: "Free",
      }),
    });
    if (!res.ok) throw await apiFailure(res);
    // A user with no name of its own takes the one just given, so the app shows it wherever it says who is
    // signed in. The persona is already made, so a failure here is noted and does not hold the person up.
    if (!(user.user_metadata as Record<string, string> | null)?.full_name) {
      const { error } = await getSupabase().auth.updateUser({ data: { full_name: name } });
      if (error) console.warn("[onboarding] saving the name on the user failed:", error.message);
    }
    // The persona profile is a free JSON dict holding the picture and the links. Saving it is best-effort and
    // never holds onboarding up: the persona itself is already made above.
    const profile: Record<string, string> = {};
    if (face) profile.avatar_url = face;
    if (socials?.linkedin) profile.linkedin = socials.linkedin;
    if (socials?.instagram) profile.instagram = socials.instagram;
    if (socials?.telegram) profile.telegram = socials.telegram;
    if (Object.keys(profile).length > 0) {
      try {
        const saved = await authFetch(`${API_BASE}/api/persona/${user.id}/profile`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ profile }),
        });
        if (!saved.ok) console.warn("[onboarding] saving the picture and links failed:", saved.status);
      } catch (e) {
        console.warn("[onboarding] saving the picture and links failed:", e);
      }
    }
    router.replace(stepToPath((await refreshOnboarding()) ?? "apps"));
  };

  let linkedInLine: ReactNode = null;
  if (canReadLinkedIn && linkedIn === "closed") {
    linkedInLine = (
      <button type="button" className="obyou-li-link" onClick={() => setLinkedIn("open")}>
        Fill this in from my LinkedIn
      </button>
    );
  } else if (linkedIn === "open" || linkedIn === "reading") {
    linkedInLine = (
      <form
        className="obyou-li"
        onSubmit={(e) => {
          e.preventDefault();
          void fillFromLinkedIn();
        }}
      >
        <input
          className="obyou-li-input"
          aria-label="Your LinkedIn profile link"
          placeholder="https://www.linkedin.com/in/your-name"
          value={linkedInUrl}
          onChange={(e) => {
            setLinkedInUrl(e.target.value);
            setLinkedInError("");
          }}
          disabled={linkedIn === "reading"}
          autoFocus
        />
        <button type="submit" className="obyou-li-btn" disabled={linkedIn === "reading"}>
          {linkedIn === "reading" ? "Reading…" : "Fill in"}
        </button>
      </form>
    );
  } else if (linkedIn === "filled") {
    linkedInLine = <p className="obyou-li-note">Filled in from your LinkedIn. Change anything I got wrong.</p>;
  } else if (linkedIn === "failed") {
    linkedInLine = (
      <p className="obyou-li-note">LinkedIn did not answer in time. Type it in, or try again later in Settings.</p>
    );
  }

  const previewName = draft.name.trim();
  const previewBio = draft.bio.trim();
  const hasTags = draft.tags.length > 0;

  return (
    <section className="obyou">
      <div className="obyou-head">
        <h1 className="obyou-title">Make your face, then say who you are.</h1>
        <p className="obyou-lede">It is what I say when someone else’s agent asks who I work for.</p>
        {linkedInLine}
        {linkedInError && <p className="obyou-error">{linkedInError}</p>}
      </div>

      <div className="obyou-card">
        <div className="obyou-main">
          <FaceMaker key={prefill.avatar ?? "drawn"} photo={prefill.avatar} onChange={setFace} />
          <PersonaCardForm
            avatar={null}
            initialName={prefill.name}
            initialBio={prefill.bio}
            initialTags={prefill.tags}
            initialSocials={{ linkedin: prefill.linkedinUrl }}
            bioPlaceholder={BIO_EXAMPLE}
            italicPlaceholder={false}
            showSocials
            compact
            onSave={handleSave}
            onDraftChange={setDraft}
            saveLabel="This is me"
          />
        </div>

        <aside className="obyou-preview" aria-labelledby="obyou-preview-title">
          <div className="obyou-preview-body">
            <h2 id="obyou-preview-title" className="obyou-preview-title">
              How I’ll introduce you
            </h2>
            <div className="obyou-preview-who">
              {face ? (
                <img className="obyou-preview-face" src={face} alt="" width={40} height={40} />
              ) : (
                <span className="obyou-preview-face" aria-hidden="true" />
              )}
              <span className={previewName ? "obyou-preview-name" : "obyou-preview-name is-empty"}>
                {previewName || "Your name"}
              </span>
            </div>
            <p className="obyou-preview-say">
              {previewName ? (
                `I work for ${previewName}.`
              ) : (
                <span className="obyou-preview-sample">I work for you.</span>
              )}{" "}
              {previewBio || (
                <span className="obyou-preview-sample" aria-hidden="true">
                  {BIO_SAMPLE}
                </span>
              )}
            </p>
            <ul
              className={hasTags ? "obyou-preview-tags" : "obyou-preview-tags is-sample"}
              aria-hidden={hasTags ? undefined : true}
            >
              {(hasTags ? draft.tags : TAG_SAMPLES).map((tag) => (
                <li key={tag}>{tag}</li>
              ))}
            </ul>
          </div>
        </aside>
      </div>
    </section>
  );
}
