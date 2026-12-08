"use client";

import { useCallback, useEffect, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { BadgeCheck, Check, LockKeyhole, LockKeyholeOpen, X } from "@/components/ui/icons";
import { Banner, Input, FieldLabel } from "@/components/ui";
import "./app-cards.css";
import { getSupabase } from "@/lib/supabase";
import { useDashboard } from "@/contexts/DashboardContext";
import { ApiError, apiGet, authFetch, getOAuthConnectCode, getTelegramLinkCode } from "@/lib/api";
import { getConcordiumState, type ConcordiumState } from "@/lib/concordium";
import { takeConnectStart } from "@/lib/connect-start";
import { shortOf } from "@/lib/receipts";
import { getVaultStatus, type VaultStatus } from "@/lib/vault";
import { CHAIN_UI } from "@/lib/chainUi";
import { WaitLine } from "@/components/ui/DotGrid";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
// The username of the Telegram bot this server runs. Empty until one is set up, and then the page offers no
// link: a link to a bot nobody here controls would hand that bot's owner the person's id.
// The pattern drops a leading @, so the name can be pasted the way Telegram shows it.
const TELEGRAM_BOT = (process.env.NEXT_PUBLIC_TELEGRAM_BOT ?? "").trim().replace(/^@/, "");

// What a card says in place of its button when this server has nothing to connect that app with.
const NOT_SET_UP = "Not set up on this server yet";
// Reading mail is a restricted Google permission, verified only after a paid security assessment. Until then no new
// connection asks for it, so nobody, Google's reviewer included, meets a permission the app was not reviewed for.
// Connections made before keep working and can still be disconnected.

// A provider as the API names it when it sends a person back here, and as people know it.
const PROVIDER_NAMES: Record<string, string> = {
  google: "Google",
  linkedin: "LinkedIn",
  github: "GitHub",
  notion: "Notion",
};

type ConnId = "linkedin" | "calendar" | "email" | "drive" | "telegram" | "twitter" | "github" | "notion";

/** The three connections that are one Google token underneath. */
type GoogleConn = "calendar" | "email" | "drive";

/** An app's own logo, from /public/apps. The files are small SVGs, so they are served as they are. */
function AppLogo({ app }: { app: "linkedin" | "calendar" | "gmail" | "drive" | "telegram" | "x" | "github" | "notion" }) {
  return <Image src={`/apps/${app}.svg`} alt="" width={20} height={20} unoptimized />;
}

interface LinkedinPreview {
  headline?: string;
  currentTitle?: string;
  currentCompany?: string;
  skillsCount?: number;
  postsCount?: number;
  profileUrl?: string;
}

/** OAuth-only platforms: connected via a plain OAuth handshake that
 *  captures the username (no scrape, no read/write permissions). */
interface SocialConn {
  connected: boolean;
  username?: string;
}

/** One part of the single Google connection. `expired`: Google refused to renew the stored sign-in (it ran out, or
 *  access was taken back at Google), so the part is on record but does not work until the owner signs in again. */
interface GooglePart {
  connected: boolean;
  expired?: boolean;
}

interface ConnState {
  /** `signedIn`: the LinkedIn sign-in is done (name and photo). `read`: the profile itself was read.
   *  `write`: posting was allowed, which is asked for on its own. */
  linkedin: { signedIn: boolean; name?: string; read: boolean; write: boolean; lastReadIso?: string } & LinkedinPreview;
  calendar: GooglePart;
  email: GooglePart;
  /** Files the persona makes in Google Drive. Google's `drive.file` permission reaches those and no others. */
  drive: GooglePart;
  telegram: { connected: boolean };
  /** Twitter is username-based, not OAuth: the handle is stored in the
   *  persona profile (profile.twitter), same place the "You" page edits it.
   *  The scrape state lives here too — `read` once real tweets have been
   *  fetched by the background web-data run. */
  twitter: {
    username: string;
    read: boolean;
    lastReadIso?: string;
    tweetsCount?: number;
    interests?: string[];
  };
  github: SocialConn;
  notion: SocialConn;
}

const EMPTY: ConnState = {
  linkedin: { signedIn: false, read: false, write: false },
  calendar: { connected: false },
  email: { connected: false },
  drive: { connected: false },
  telegram: { connected: false },
  twitter: { username: "", read: false },
  github: { connected: false },
  notion: { connected: false },
};

const LINKEDIN_REAL_DATA_KEYS = ["headline", "experience", "education", "skills", "summary"] as const;

function hasRealLinkedinData(rawProfile: Record<string, unknown>): boolean {
  return LINKEDIN_REAL_DATA_KEYS.some((k) => rawProfile[k]);
}

/** Google features share one token; disconnecting one drops all of them. */
function googleSiblingsNote(conn: ConnState, self: GoogleConn): string {
  const label: Record<GoogleConn, string> = {
    calendar: "calendar",
    email: "email access",
    drive: "Drive files",
  };
  const others = (["calendar", "email", "drive"] as const)
    .filter((k) => k !== self && conn[k].connected)
    .map((k) => label[k]);
  if (!others.length) return "";
  return `This will also disconnect your ${others.join(" and ")}. They share the same Google account.`;
}

function timeAgo(iso: string | undefined): string {
  if (!iso) return "";
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 0) return "just now";
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"} ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} hour${h === 1 ? "" : "s"} ago`;
  const d = Math.floor(h / 24);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

/** Accepts "@handle", "handle", or a profile URL like
 *  https://x.com/handle — returns the bare handle. */
function normalizeTwitterHandle(raw: string): string {
  let v = raw.trim().replace(/^@/, "");
  if (/^https?:\/\//i.test(v)) {
    try {
      v = new URL(v).pathname.split("/").filter(Boolean).pop() ?? v;
    } catch {
      // not a parseable URL — keep the raw value as-is
    }
  }
  return v.replace(/[/\s]+$/, "");
}

export default function VaultPage() {
  const { user } = useDashboard();
  const router = useRouter();
  const [conn, setConn] = useState<ConnState>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState<ConnId | null>(null);
  const [confirming, setConfirming] = useState<ConnId | null>(null);
  const [oauthFlash, setOauthFlash] =
    useState<{ tone: "success" | "danger"; msg: string } | null>(null);
  // True while a background LinkedIn scrape is believed to be in flight —
  // covers the gap (up to a few minutes: profile + posts actors on the web-data service)
  // between "clicked connect/refresh" and the row actually updating.
  // Without this the card just sat there looking unchanged, which read
  // as "nothing happened."
  const [linkedinScraping, setLinkedinScraping] = useState(false);
  const [linkedinNotice, setLinkedinNotice] = useState<string | null>(null);
  // Twitter has the same gap: "saved the handle" vs "scrape landed".
  const [twitterScraping, setTwitterScraping] = useState(false);
  const [twitterNotice, setTwitterNotice] = useState<string | null>(null);
  // Scraping is strictly opt-in and URL-driven: LinkedIn's OAuth only
  // gives us the user's name (no profile URL — that needs LinkedIn
  // partner-tier API access we don't have), so the user pastes their
  // real URL and we scrape exactly that profile — never a guess at
  // someone else who shares their name. This input is the correction
  // path, reachable whether or not they're already "connected".
  const [linkedinUrlInput, setLinkedinUrlInput] = useState("");
  // Twitter is username-based: the handle lives in the persona profile
  // (profile.twitter), not in an OAuth token. The whole profile blob is
  // kept so saves can merge the twitter key without clobbering anything
  // else the user set (same pattern as the "You" page).
  const [twitterUsernameInput, setTwitterUsernameInput] = useState("");
  // The link and handle fields stay folded until asked for: always open, they made one card twice its neighbours'
  // height and sat under a button that did the same thing.
  const [linkedinFormOpen, setLinkedinFormOpen] = useState(false);
  const [twitterFormOpen, setTwitterFormOpen] = useState(false);
  const [personaProfile, setPersonaProfile] = useState<Record<string, unknown>>({});
  // Whether this server encrypts app tokens in its database. Unknown until it has answered.
  const [tokensEncrypted, setTokensEncrypted] = useState<boolean | null>(null);
  // The sealed vault's proof as the API last checked it. Undefined while loading, null when the API is silent.
  const [vault, setVault] = useState<VaultStatus | null | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    void getVaultStatus().then((status) => {
      if (!cancelled) setVault(status);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  // Which apps this server has registered with their providers, as the API reports it.
  const [setUp, setSetUp] = useState<Record<string, boolean>>({});

  const refresh = useCallback(async () => {
    const sb = getSupabase();
    const { data: { session } } = await sb.auth.getSession();
    const jwt = session?.access_token;
    if (!jwt) return;

    const [connRes, linkedinRes, twitterRes, personaRes] = await Promise.all([
      fetch(`${API}/api/connections/`, {
        headers: { Authorization: `Bearer ${jwt}` },
      }),
      fetch(`${API}/api/linkedin/me`, {
        headers: { Authorization: `Bearer ${jwt}` },
      }),
      fetch(`${API}/api/twitter/me`, {
        headers: { Authorization: `Bearer ${jwt}` },
      }),
      session?.user?.id
        ? authFetch(`${API}/api/persona/${session.user.id}/status`)
        : Promise.resolve(null),
    ]);

    let google: { connected: boolean; scopes: string; sign_in_expired?: boolean } = { connected: false, scopes: "" };
    let linkedinOauth = false;
    let linkedinPosting = false;
    let telegram = { connected: false };
    let github: SocialConn = { connected: false };
    let notion: SocialConn = { connected: false };
    if (connRes.ok) {
      const data = await connRes.json();
      setTokensEncrypted(data.tokens_encrypted === true);
      setSetUp(data.set_up ?? {});
      google = data.connections?.google ?? google;
      linkedinOauth = data.connections?.linkedin?.connected ?? false;
      linkedinPosting = String(data.connections?.linkedin?.scopes ?? "")
        // LinkedIn lists the granted scopes with commas.
        .split(/[\s,]+/)
        .includes("w_member_social");
      telegram = data.connections?.telegram ?? telegram;
      github = data.connections?.github ?? github;
      notion = data.connections?.notion ?? notion;
    }

    let twitterUsername = "";
    if (personaRes && personaRes.ok) {
      const data = await personaRes.json();
      const profile = (data?.profile || {}) as Record<string, unknown>;
      setPersonaProfile(profile);
      twitterUsername = String(profile.twitter || "");
    }

    // Twitter scrape state — `read` once real tweets are stored (same
    // "present alone isn't proof" logic as LinkedIn: a saved handle with
    // a failed/never-run scrape must keep the connect/retry path visible).
    let twitterRead = false;
    let twitterLastReadIso: string | undefined;
    let twitterTweetsCount: number | undefined;
    let twitterInterests: string[] | undefined;
    if (twitterRes.ok) {
      const data = await twitterRes.json();
      if (data.present && Array.isArray(data.raw_tweets) && data.raw_tweets.length > 0) {
        twitterRead = true;
        twitterLastReadIso = data.scraped_at || undefined;
        twitterTweetsCount = data.tweets_count ?? data.raw_tweets.length;
        twitterInterests = Array.isArray(data.facts) ? data.facts : undefined;
      }
      // The handle the posts were read from. The persona profile may not carry one (a handle saved before the
      // profile kept it), and without it the card said "Not connected" next to the posts it had read.
      if (!twitterUsername && typeof data.handle === "string") twitterUsername = data.handle;
    }

    let linkedinRead = false;
    let linkedinLastReadIso: string | undefined;
    let linkedinPreview: LinkedinPreview = {};
    let linkedinName: string | undefined;
    if (linkedinRes.ok) {
      const data = await linkedinRes.json();
      linkedinName = data.raw_profile?.full_name || undefined;
      // `present` alone isn't enough — a just-connected or failed-scrape
      // row exists with no real content, and once `connected` is true the
      // card only offers "Disconnect" (no retry button). Gating on actual
      // profile fields keeps the connect/retry button visible until there's
      // real data, so a failed background scrape can be retried in place
      // instead of requiring a full disconnect + reconnect.
      const rawProfile = data.raw_profile || {};
      if (data.present && hasRealLinkedinData(rawProfile)) {
        linkedinRead = true;
        linkedinLastReadIso = data.scraped_at;
        const topExperience = (rawProfile.experience || [])[0] || {};
        linkedinPreview = {
          headline: rawProfile.headline || undefined,
          currentTitle: topExperience.title || undefined,
          currentCompany: topExperience.companyName || topExperience.company || undefined,
          skillsCount: Array.isArray(rawProfile.skills) ? rawProfile.skills.length : undefined,
          postsCount: Array.isArray(data.raw_posts) ? data.raw_posts.length : undefined,
          profileUrl: data.profile_url || undefined,
        };
      }
    }

    const scopes = google.scopes || "";
    setConn({
      linkedin: {
        signedIn: linkedinOauth,
        name: linkedinName,
        read: linkedinRead,
        write: linkedinOauth && linkedinPosting,
        lastReadIso: linkedinLastReadIso,
        ...linkedinPreview,
      },
      calendar: { connected: google.connected && scopes.includes("calendar"), expired: google.sign_in_expired === true },
      email: { connected: google.connected && scopes.includes("gmail"), expired: google.sign_in_expired === true },
      drive: { connected: google.connected && scopes.includes("drive.file"), expired: google.sign_in_expired === true },
      telegram,
      twitter: {
        username: twitterUsername,
        read: twitterRead,
        lastReadIso: twitterLastReadIso,
        tweetsCount: twitterTweetsCount,
        interests: twitterInterests,
      },
      github,
      notion,
    });
    setLoading(false);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Polls /api/linkedin/me until the scrape that was just kicked off
  // actually lands (real profile fields + a scraped_at newer than
  // `sinceIso`), or gives up after ~3 minutes. That's the realistic upper
  // bound for the profile + posts web-data actors combined. Without this,
  // clicking connect/refresh looked like a no-op for however long the
  // scrape actually took.
  const pollLinkedinUntilReady = useCallback(
    async (sinceIso: string | undefined) => {
      setLinkedinScraping(true);
      setLinkedinNotice(null);
      const sb = getSupabase();
      const { data: { session } } = await sb.auth.getSession();
      const jwt = session?.access_token;
      if (!jwt) {
        setLinkedinScraping(false);
        return;
      }
      const attempts = 22; // ~3 minutes at 8s apart
      for (let i = 0; i < attempts; i++) {
        await new Promise((r) => setTimeout(r, 8000));
        try {
          const res = await fetch(`${API}/api/linkedin/me`, {
            headers: { Authorization: `Bearer ${jwt}` },
          });
          if (res.ok) {
            const data = await res.json();
            const rawProfile = data.raw_profile || {};
            const ready =
              data.present &&
              hasRealLinkedinData(rawProfile) &&
              data.scraped_at &&
              data.scraped_at !== sinceIso;
            if (ready) {
              await refresh();
              setLinkedinScraping(false);
              return;
            }
          }
        } catch {
          // transient — keep polling
        }
      }
      setLinkedinScraping(false);
      setLinkedinNotice(
        "Still working. This can take longer than a few minutes. It shows up here when it is done, and you do not need to connect again.",
      );
      await refresh();
    },
    [refresh],
  );

  // Polls /api/twitter/me until the scrape that was just kicked off
  // actually lands (raw tweets stored with a scraped_at newer than
  // `sinceIso`), or gives up after ~2 minutes. Tweet Scraper V2 usually
  // returns in well under a minute, so this is generous headroom.
  const pollTwitterUntilReady = useCallback(
    async (sinceIso: string | undefined) => {
      setTwitterScraping(true);
      setTwitterNotice(null);
      const sb = getSupabase();
      const { data: { session } } = await sb.auth.getSession();
      const jwt = session?.access_token;
      if (!jwt) {
        setTwitterScraping(false);
        return;
      }
      const attempts = 15; // ~2 minutes at 8s apart
      for (let i = 0; i < attempts; i++) {
        await new Promise((r) => setTimeout(r, 8000));
        try {
          const res = await fetch(`${API}/api/twitter/me`, {
            headers: { Authorization: `Bearer ${jwt}` },
          });
          if (res.ok) {
            const data = await res.json();
            const ready =
              data.present &&
              Array.isArray(data.raw_tweets) &&
              data.raw_tweets.length > 0 &&
              data.scraped_at &&
              data.scraped_at !== sinceIso;
            if (ready) {
              await refresh();
              setTwitterScraping(false);
              return;
            }
          }
        } catch {
          // transient — keep polling
        }
      }
      setTwitterScraping(false);
      setTwitterNotice(
        "Still working. This can take a couple of minutes. It shows up here when it is done, and you do not need to add the handle again.",
      );
      await refresh();
    },
    [refresh],
  );

  // OAuth callback flash — strip ?oauth=... and refresh state.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const provider = params.get("oauth");
    const status = params.get("status");
    if (provider && status) {
      // Started from another page (Today's "Connect"): a success goes straight back there, where the step now
      // shows as done. A failure stays here, where the reason is shown.
      const startedOn = takeConnectStart();
      if (status === "success" && startedOn && startedOn !== "/dashboard/vault") {
        router.replace(startedOn);
        return;
      }
      const detail = params.get("detail");
      const reason = detail && detail !== "already-granted"
        ? detail.length > 200 ? `${detail.slice(0, 200)}…` : detail
        : "";
      const name = PROVIDER_NAMES[provider] ?? provider;
      setOauthFlash(
        status === "success"
          ? { tone: "success", msg: `${name} connected.` }
          : {
              tone: "danger",
              msg: reason
                ? `${name} didn't connect: ${reason}`
                : `${name} didn't go through. Try again?`,
            },
      );
      window.history.replaceState(null, "", "/dashboard/vault");
      void refresh();
      if (provider === "linkedin" && status === "success") {
        (async () => {
          const sb = getSupabase();
          const { data: { session } } = await sb.auth.getSession();
          if (!session?.access_token) return;
          // Scraping requires a profile URL (name guessing is gone). Only
          // auto-kick the scrape when one is already stored; otherwise
          // point the user at the paste-URL field on this card.
          const liRes = await fetch(`${API}/api/linkedin/me`, {
            headers: { Authorization: `Bearer ${session.access_token}` },
          }).catch(() => null);
          const li = liRes && liRes.ok ? await liRes.json().catch(() => ({})) : {};
          if (li.profile_url) {
            fetch(`${API}/api/linkedin/scrape`, {
              method: "POST",
              headers: { Authorization: `Bearer ${session.access_token}` },
            }).catch(() => {});
            void pollLinkedinUntilReady(undefined);
          } else {
            setLinkedinNotice(
              "Connected. Paste your LinkedIn profile link below so your agent can read your profile. The LinkedIn sign-in alone does not say which profile is yours.",
            );
            setLinkedinFormOpen(true);
          }
        })();
      }
      const t = setTimeout(() => setOauthFlash(null), 4000);
      return () => clearTimeout(t);
    }
  }, [refresh, pollLinkedinUntilReady, router]);

  const buildGoogleConnect = async (features: string): Promise<string | null> => {
    const sb = getSupabase();
    const { data: { session } } = await sb.auth.getSession();
    if (!session?.access_token) return null;
    // Calendar and Email are each their own explicit opt-in. Email is kept
    // separate since sending mail on the user's behalf is a higher-trust
    // action than reading free/busy blocks. The backend unions this request
    // with whatever scopes are already granted, so connecting one feature
    // never revokes another.
    let code: string;
    try {
      code = await getOAuthConnectCode();
    } catch {
      return null;
    }
    return `${API}/api/oauth/google/authorize?features=${features}&code=${encodeURIComponent(code)}`;
  };

  const connectLinkedIn = async (force = false, profileUrl?: string) => {
    setWorking("linkedin");
    const sinceIso = conn.linkedin.lastReadIso;
    try {
      const sb = getSupabase();
      const { data: { session } } = await sb.auth.getSession();
      if (!session?.access_token) return;
      const params = new URLSearchParams();
      if (force) params.set("force", "1");
      if (profileUrl) params.set("profile_url", profileUrl);
      const qs = params.toString();
      const resp = await fetch(`${API}/api/linkedin/scrape${qs ? `?${qs}` : ""}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      if (!resp.ok) {
        const body = await resp.json().catch(() => null);
        console.error("the read did not start", body);
        setLinkedinNotice(
          "That read did not start. Try again in a moment.",
        );
        return;
      }
      void pollLinkedinUntilReady(sinceIso);
    } finally {
      setWorking(null);
    }
  };

  // `posting` asks LinkedIn for the right to post as well. A plain connect asks only for name and photo.
  const oauthLinkedIn = (posting: boolean) => {
    setWorking("linkedin");
    const sb = getSupabase();
    sb.auth.getSession().then(async ({ data: { session } }) => {
      if (!session?.access_token) return;
      const code = await getOAuthConnectCode();
      window.location.href =
        `${API}/api/oauth/linkedin/authorize?code=${encodeURIComponent(code)}${posting ? "&posting=1" : ""}`;
    }).catch(() => setWorking(null));
  };

  // Twitter has no OAuth — the handle is saved straight into the persona
  // profile (profile.twitter), merged with the rest of the profile blob so
  // nothing else the user set gets clobbered. Saving the handle also kicks
  // off the first scrape; the card polls until real tweets land.
  const saveTwitterUsername = async () => {
    const handle = normalizeTwitterHandle(twitterUsernameInput);
    if (!user || !handle) return;
    setWorking("twitter");
    try {
      const res = await authFetch(`${API}/api/persona/${user.id}/profile`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profile: { ...personaProfile, twitter: handle } }),
      });
      if (res.ok) {
        setTwitterUsernameInput("");
        setTwitterFormOpen(false);
        const sb = getSupabase();
        const { data: { session } } = await sb.auth.getSession();
        if (session?.access_token) {
          const scrapeRes = await fetch(
            `${API}/api/twitter/scrape?handle=${encodeURIComponent(handle)}`,
            { method: "POST", headers: { Authorization: `Bearer ${session.access_token}` } },
          ).catch(() => null);
          if (scrapeRes && !scrapeRes.ok) {
            const body = await scrapeRes.json().catch(() => null);
            console.error("the read did not start", body);
            setTwitterNotice(
              "That read did not start. Try again in a moment.",
            );
            await refresh();
            return;
          }
          void pollTwitterUntilReady(undefined);
          return;
        }
        await refresh();
      }
    } finally {
      setWorking(null);
    }
  };

  // Manual refresh — same path as the LinkedIn card's "Refresh now".
  const refreshTwitter = async () => {
    const handle = conn.twitter.username;
    if (!handle) return;
    setWorking("twitter");
    const sinceIso = conn.twitter.lastReadIso;
    try {
      const sb = getSupabase();
      const { data: { session } } = await sb.auth.getSession();
      if (!session?.access_token) return;
      const resp = await fetch(
        `${API}/api/twitter/scrape?handle=${encodeURIComponent(handle)}`,
        { method: "POST", headers: { Authorization: `Bearer ${session.access_token}` } },
      );
      if (!resp.ok) {
        const body = await resp.json().catch(() => null);
        console.error("the read did not start", body);
        setTwitterNotice(
          "That read did not start. Try again in a moment.",
        );
        return;
      }
      void pollTwitterUntilReady(sinceIso);
    } finally {
      setWorking(null);
    }
  };

  const disconnect = async (which: ConnId) => {
    setWorking(which);
    try {
      const sb = getSupabase();
      const { data: { session } } = await sb.auth.getSession();
      const jwt = session?.access_token;
      if (!jwt) return;

      if (which === "linkedin") {
        await Promise.all([
          fetch(`${API}/api/linkedin/me`, {
            method: "DELETE",
            headers: { Authorization: `Bearer ${jwt}` },
          }),
          fetch(`${API}/api/connections/linkedin`, {
            method: "DELETE",
            headers: { Authorization: `Bearer ${jwt}` },
          }),
        ]);
      } else if (which === "telegram") {
        await fetch(`${API}/api/connections/telegram`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${jwt}` },
        });
      } else if (which === "twitter") {
        await Promise.all([
          authFetch(`${API}/api/persona/${session.user.id}/profile`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ profile: { ...personaProfile, twitter: "" } }),
          }),
          fetch(`${API}/api/twitter/me`, {
            method: "DELETE",
            headers: { Authorization: `Bearer ${jwt}` },
          }),
        ]);
      } else if (which === "github" || which === "notion") {
        await fetch(`${API}/api/connections/${which}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${jwt}` },
        });
      } else if (which === "calendar" || which === "email" || which === "drive") {
        // Calendar, Email and Drive share the underlying Google token.
        // Dropping one drops every one that was granted — we tell the user
        // that in the inline confirm (see googleSiblingsNote).
        await fetch(`${API}/api/connections/google`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${jwt}` },
        });
      }
      setConfirming(null);
      await refresh();
    } finally {
      setWorking(null);
    }
  };

  const handleConnect = async (id: ConnId) => {
    if (id === "linkedin") {
      if (!conn.linkedin.signedIn && !conn.linkedin.read) {
        oauthLinkedIn(false);
        return;
      }
      if (!conn.linkedin.read) {
        // Signed in, profile not read yet. Reading is driven by the profile link, so open the paste field
        // instead of starting a read that would skip.
        setLinkedinNotice("Paste your LinkedIn profile link below so your agent can read your profile.");
        setLinkedinFormOpen(true);
        return;
      }
      await connectLinkedIn();
      return;
    }
    if (id === "telegram") {
      if (!user || !TELEGRAM_BOT) return;
      // Opened before the code arrives: a window opened after an await is treated as a pop-up and blocked.
      const tab = window.open("", "_blank");
      setWorking(id);
      try {
        const code = await getTelegramLinkCode();
        const link = `https://t.me/${TELEGRAM_BOT}?start=${encodeURIComponent(code)}`;
        if (tab) tab.location.href = link;
        else window.location.href = link;
      } catch (err) {
        tab?.close();
        console.warn("Telegram link code failed", err);
      } finally {
        setWorking(null);
      }
      return;
    }
    if (id === "twitter") {
      // No OAuth for Twitter: connecting is typing the handle.
      setTwitterFormOpen(true);
      return;
    }
    if (id === "github" || id === "notion") {
      // OAuth-only connect: redirect to the backend authorize endpoint,
      // which bounces to the provider and back to this page with a flash.
      setWorking(id);
      const sb = getSupabase();
      const { data: { session } } = await sb.auth.getSession();
      if (!session?.access_token) {
        setWorking(null);
        return;
      }
      try {
        const code = await getOAuthConnectCode();
        window.location.href = `${API}/api/oauth/${id}/authorize?code=${encodeURIComponent(code)}`;
      } catch {
        setWorking(null);
      }
      return;
    }
    // What is left is Google's three. Each is asked for by the name the API gives that set of permissions.
    const feature = id === "email" ? "gmail" : id === "drive" ? "docs" : "calendar";
    const url = await buildGoogleConnect(feature);
    if (url) window.location.href = url;
  };

  // One array of cards so the page can split them into a "Connected"
  // section and a "Not connected" section. A card belongs to the
  // connected group while it has a live connection — LinkedIn also
  // counts while a background scrape is in flight, since it's
  // connected-but-not-yet-ready rather than flatly disconnected.
  // An API that does not say which apps it has (an older one) is taken to have them all.
  const notSetUp = (provider: string) => (setUp[provider] === false ? NOT_SET_UP : undefined);

  const linkedinLinked = conn.linkedin.signedIn || conn.linkedin.read;
  // Without the service that reads public profiles, a pasted link would be saved and never read.
  const linkedinLinkUsable = setUp.linkedin_profile !== false;
  const twitterLinked = !!conn.twitter.username;

  const connectorCards = [
    {
      connected: linkedinLinked || linkedinScraping,
      card: (
        <ConnectorCard
          key="linkedin"
          id="linkedin"
          unavailable={notSetUp("linkedin")}
          icon={<AppLogo app="linkedin" />}
          name="LinkedIn"
          connected={linkedinLinked}
          pending={linkedinScraping}
          pendingLabel="Reading…"
          loading={loading}
          working={working === "linkedin"}
          confirming={confirming === "linkedin"}
          description={
            conn.linkedin.write
              ? "Your agent knows your LinkedIn and may post for you. It asks you before each post."
              : "Connecting shares your name and photo, nothing else. Your agent never posts unless you press Allow posting."
          }
          permission={conn.linkedin.write ? "Can post" : "Read only"}
          account={
            linkedinLinked || linkedinScraping
              ? {
                  title: conn.linkedin.name || "Your LinkedIn profile",
                  detail: linkedinScraping
                    ? "Reading your profile. This usually takes one or two minutes."
                    : conn.linkedin.read
                      ? `Last read ${timeAgo(conn.linkedin.lastReadIso) || "recently"}`
                      : "Profile not read yet",
                  tools: [
                    ...(conn.linkedin.read
                      ? [{ label: "Read again", onClick: () => void connectLinkedIn(true), disabled: linkedinScraping }]
                      : []),
                    ...(linkedinLinkUsable && !linkedinFormOpen
                      ? [
                          {
                            label: conn.linkedin.read ? "Use another link" : "Add profile link",
                            onClick: () => setLinkedinFormOpen(true),
                            disabled: linkedinScraping,
                          },
                        ]
                      : []),
                  ],
                  readout: conn.linkedin.read ? (
                    <>
                      <p>{conn.linkedin.headline || "(no headline set)"}</p>
                      {(conn.linkedin.currentTitle || conn.linkedin.currentCompany) && (
                        <p>
                          Current: {conn.linkedin.currentTitle || "not set"}
                          {conn.linkedin.currentCompany ? ` @ ${conn.linkedin.currentCompany}` : ""}
                        </p>
                      )}
                      <p>
                        {conn.linkedin.skillsCount ?? 0} skill{conn.linkedin.skillsCount === 1 ? "" : "s"} ·{" "}
                        {conn.linkedin.postsCount ?? 0} recent post{conn.linkedin.postsCount === 1 ? "" : "s"}
                      </p>
                      {conn.linkedin.profileUrl && (
                        <a href={conn.linkedin.profileUrl} target="_blank" rel="noreferrer">
                          View the profile we scraped ↗
                        </a>
                      )}
                    </>
                  ) : undefined,
                }
              : undefined
          }
          // Once the profile is read, or while the open field already explains the next step, the notice is stale.
          notice={
            !conn.linkedin.read && !linkedinScraping && !linkedinFormOpen ? linkedinNotice ?? undefined : undefined
          }
          connectLabel="Connect LinkedIn"
          confirmNote={
            conn.linkedin.write
              ? "This signs your agent out of LinkedIn, removes what it read and the right to post."
              : "This signs your agent out of LinkedIn and removes what it read."
          }
          onConnect={() => handleConnect("linkedin")}
          onAskDisconnect={() => setConfirming("linkedin")}
          onCancelConfirm={() => setConfirming(null)}
          onConfirmDisconnect={() => disconnect("linkedin")}
          actions={[
            ...(linkedinLinked && !conn.linkedin.write
              ? [{ label: "Allow posting", onClick: () => oauthLinkedIn(true) }]
              : []),
            // A profile can be read from its link alone, before or without the LinkedIn sign-in.
            ...(!linkedinLinked && !linkedinScraping && linkedinLinkUsable
              ? [{ label: "Paste profile link", onClick: () => setLinkedinFormOpen(true), ghost: true }]
              : []),
          ]}
          form={
            linkedinLinkUsable
              ? {
                  open: linkedinFormOpen,
                  inputId: "linkedin-profile-url-input",
                  label: "LinkedIn profile link",
                  hint: conn.linkedin.read
                    ? "Wrong profile? Paste your exact profile link to fix it."
                    : "That is how your agent finds your profile: the LinkedIn sign-in alone does not say which one is yours.",
                  placeholder: "https://www.linkedin.com/in/your-name",
                  value: linkedinUrlInput,
                  onChange: setLinkedinUrlInput,
                  submitLabel: "Use this link",
                  busy: working === "linkedin" || linkedinScraping,
                  onSubmit: () => {
                    const url = linkedinUrlInput.trim();
                    if (!url) return;
                    void connectLinkedIn(true, url);
                    setLinkedinUrlInput("");
                    setLinkedinFormOpen(false);
                  },
                  onCancel: () => {
                    setLinkedinUrlInput("");
                    setLinkedinFormOpen(false);
                  },
                }
              : undefined
          }
        />
      ),
    },
    {
      connected: conn.calendar.connected,
      card: (
        <ConnectorCard
          key="calendar"
          id="calendar"
          unavailable={notSetUp("google")}
          icon={<AppLogo app="calendar" />}
          name="Calendar"
          connected={conn.calendar.connected}
          pending={conn.calendar.connected && conn.calendar.expired}
          pendingLabel="Sign-in expired"
          actions={conn.calendar.connected && conn.calendar.expired ? [{ label: "Sign in again", onClick: () => handleConnect("calendar") }] : undefined}
          loading={loading}
          working={working === "calendar"}
          confirming={confirming === "calendar"}
          description="Your agent reads your calendar, titles and times included, and can add or remove events. When someone else's agent asks for a change, your rules decide: by default it waits for your yes."
          account={
            conn.calendar.expired
              ? { title: "Google no longer accepts this sign-in", detail: "Sign in again and your agent can read your calendar" }
              : conn.calendar.connected
                ? { title: "Your primary calendar", detail: "Reads events and can add or remove them" }
                : undefined
          }
          connectLabel="Let my agent use my calendar"
          permission="Can edit"
          confirmNote={googleSiblingsNote(conn, "calendar")}
          onConnect={() => handleConnect("calendar")}
          onAskDisconnect={() => setConfirming("calendar")}
          onCancelConfirm={() => setConfirming(null)}
          onConfirmDisconnect={() => disconnect("calendar")}
        />
      ),
    },
    {
      connected: conn.email.connected,
      card: (
        <ConnectorCard
          key="email"
          id="email"
          unavailable={notSetUp("google")}
          icon={<AppLogo app="gmail" />}
          name="Email"
          connected={conn.email.connected}
          pending={conn.email.connected && conn.email.expired}
          pendingLabel="Sign-in expired"
          actions={conn.email.connected && conn.email.expired ? [{ label: "Sign in again", onClick: () => handleConnect("email") }] : undefined}
          loading={loading}
          working={working === "email"}
          confirming={confirming === "email"}
          description="Your agent can search your inbox and send mail for you when you ask it to in chat."
          account={
            conn.email.expired
              ? { title: "Google no longer accepts this sign-in", detail: "Sign in again and your agent can use your inbox" }
              : conn.email.connected
                ? { title: "Your Gmail inbox", detail: "Read and send" }
                : undefined
          }
          connectLabel="Let my agent send mail for me"
          permission="Can send"
          confirmNote={googleSiblingsNote(conn, "email")}
          onConnect={() => handleConnect("email")}
          onAskDisconnect={() => setConfirming("email")}
          onCancelConfirm={() => setConfirming(null)}
          onConfirmDisconnect={() => disconnect("email")}
        />
      ),
    },
    {
      connected: conn.drive.connected,
      card: (
        <ConnectorCard
          key="drive"
          id="drive"
          unavailable={notSetUp("google")}
          icon={<AppLogo app="drive" />}
          name="Drive"
          connected={conn.drive.connected}
          pending={conn.drive.connected && conn.drive.expired}
          pendingLabel="Sign-in expired"
          actions={conn.drive.connected && conn.drive.expired ? [{ label: "Sign in again", onClick: () => handleConnect("drive") }] : undefined}
          loading={loading}
          working={working === "drive"}
          confirming={confirming === "drive"}
          description="Your agent makes documents, spreadsheets and folders in your Google Drive, and can open the ones it made. The rest of your Drive stays out of its reach."
          account={
            conn.drive.expired
              ? { title: "Google no longer accepts this sign-in", detail: "Sign in again and your agent can make files" }
              : conn.drive.connected
                ? { title: "Only the files it makes", detail: "The rest of your Drive stays closed to it" }
                : undefined
          }
          connectLabel="Let my agent make files in Drive"
          permission="Can create"
          confirmNote={googleSiblingsNote(conn, "drive")}
          onConnect={() => handleConnect("drive")}
          onAskDisconnect={() => setConfirming("drive")}
          onCancelConfirm={() => setConfirming(null)}
          onConfirmDisconnect={() => disconnect("drive")}
        />
      ),
    },
    {
      connected: conn.telegram.connected,
      card: (
        <ConnectorCard
          key="telegram"
          id="telegram"
          icon={<AppLogo app="telegram" />}
          name="Telegram"
          connected={conn.telegram.connected}
          loading={loading}
          working={working === "telegram"}
          confirming={confirming === "telegram"}
          description="Your agent can text with you on Telegram. Message it from your phone, and its replies show here too."
          account={
            conn.telegram.connected
              ? { title: "Your Telegram chat", detail: "Replies there show here too" }
              : undefined
          }
          connectLabel="Let my agent text me on Telegram"
          unavailable={TELEGRAM_BOT ? notSetUp("telegram") : NOT_SET_UP}
          confirmNote="Your agent will stop replying on Telegram."
          onConnect={() => handleConnect("telegram")}
          onAskDisconnect={() => setConfirming("telegram")}
          onCancelConfirm={() => setConfirming(null)}
          onConfirmDisconnect={() => disconnect("telegram")}
        />
      ),
    },
    {
      connected: twitterLinked || twitterScraping,
      card: (
        <ConnectorCard
          key="twitter"
          id="twitter"
          unavailable={notSetUp("twitter")}
          icon={<AppLogo app="x" />}
          name="X (Twitter)"
          connected={twitterLinked}
          pending={twitterScraping}
          pendingLabel="Reading…"
          loading={loading}
          working={working === "twitter"}
          confirming={confirming === "twitter"}
          description="Your agent reads your public X posts to learn what you care about. It reads the public profile only, and posts nothing."
          permission="Read only"
          account={
            twitterLinked || twitterScraping
              ? {
                  title: conn.twitter.username ? `@${conn.twitter.username}` : "Your X profile",
                  detail: conn.twitter.read
                    ? `Read ${conn.twitter.tweetsCount ?? 0} post${conn.twitter.tweetsCount === 1 ? "" : "s"} · Last read ${timeAgo(conn.twitter.lastReadIso) || "recently"}`
                    : "The first read is under way",
                  tools: [
                    ...(conn.twitter.read
                      ? [{ label: "Read again", onClick: () => void refreshTwitter(), disabled: twitterScraping }]
                      : []),
                    ...(notSetUp("twitter") || twitterFormOpen
                      ? []
                      : [{ label: "Change handle", onClick: () => setTwitterFormOpen(true) }]),
                  ],
                  readout: conn.twitter.read ? (
                    <>
                      <p>Your latest {conn.twitter.tweetsCount ?? 0} posts</p>
                      {conn.twitter.interests && conn.twitter.interests.length > 0 && (
                        <p>Currently into: {conn.twitter.interests.slice(0, 6).join(", ")}</p>
                      )}
                      <a href={`https://x.com/${conn.twitter.username}`} target="_blank" rel="noreferrer">
                        View the profile we scraped ↗
                      </a>
                    </>
                  ) : undefined,
                }
              : undefined
          }
          notice={!conn.twitter.read ? twitterNotice ?? undefined : undefined}
          connectLabel="Add my username"
          confirmNote="This clears your saved username and any scraped post data."
          onConnect={() => handleConnect("twitter")}
          onAskDisconnect={() => setConfirming("twitter")}
          onCancelConfirm={() => setConfirming(null)}
          onConfirmDisconnect={() => disconnect("twitter")}
          form={
            notSetUp("twitter")
              ? undefined
              : {
                  open: twitterFormOpen,
                  inputId: "twitter-username-input",
                  label: "X username",
                  hint: conn.twitter.username
                    ? "Wrong handle? Paste your exact handle to fix it."
                    : "Your agent reads your public X profile from there.",
                  placeholder: "@handle or https://x.com/handle",
                  value: twitterUsernameInput,
                  onChange: setTwitterUsernameInput,
                  submitLabel: "Use this handle",
                  busy: working === "twitter",
                  onSubmit: () => void saveTwitterUsername(),
                  onCancel: () => {
                    setTwitterUsernameInput("");
                    setTwitterFormOpen(false);
                  },
                }
          }
        />
      ),
    },
    {
      connected: conn.github.connected,
      card: (
        <ConnectorCard
          key="github"
          id="github"
          unavailable={notSetUp("github")}
          icon={<AppLogo app="github" />}
          name="GitHub"
          connected={conn.github.connected}
          loading={loading}
          working={working === "github"}
          confirming={confirming === "github"}
          description="Your agent reads your GitHub profile to learn what you build. It reads only, and never changes your repositories."
          permission="Read only"
          account={
            conn.github.connected
              ? {
                  title: conn.github.username ? `@${conn.github.username}` : "Your GitHub account",
                  detail: "Your profile, not your code",
                }
              : undefined
          }
          connectLabel="Connect my GitHub"
          confirmNote="Your agent will lose access to your GitHub profile."
          onConnect={() => handleConnect("github")}
          onAskDisconnect={() => setConfirming("github")}
          onCancelConfirm={() => setConfirming(null)}
          onConfirmDisconnect={() => disconnect("github")}
        />
      ),
    },
    {
      connected: conn.notion.connected,
      card: (
        <ConnectorCard
          key="notion"
          id="notion"
          unavailable={notSetUp("notion")}
          icon={<AppLogo app="notion" />}
          name="Notion"
          connected={conn.notion.connected}
          loading={loading}
          working={working === "notion"}
          confirming={confirming === "notion"}
          description="Your agent reads and writes the Notion pages you pick when you connect. Pages you do not pick stay out of its reach."
          account={
            conn.notion.connected
              ? { title: "The pages you picked", detail: "Other pages stay out of its reach" }
              : undefined
          }
          connectLabel="Connect my Notion"
          permission="Can edit"
          confirmNote="Your agent will lose access to your Notion pages."
          onConnect={() => handleConnect("notion")}
          onAskDisconnect={() => setConfirming("notion")}
          onCancelConfirm={() => setConfirming(null)}
          onConfirmDisconnect={() => disconnect("notion")}
        />
      ),
    },
  ];
  const connectedCards = connectorCards.filter((c) => c.connected);
  const notConnectedCards = connectorCards.filter((c) => !c.connected);

  return (
    <div className="vault-page">
      <div className="vault-main">
        {oauthFlash && (
          <Banner tone={oauthFlash.tone} onDismiss={() => setOauthFlash(null)}>
            {oauthFlash.msg}
          </Banner>
        )}

        {/* Said plainly: whether the sealed vault runs, what it holds today, and that the keys to the apps are not in it yet. */}
        {vault?.trusted ? (
          <div className="vault-seal vault-seal--on">
            <span className="vault-seal-ico" aria-hidden="true">
              <LockKeyhole size={17} />
            </span>
            <div>
              <b>The vault is running. It opens your memory and signs for your wallet. Your app keys are not in it yet.</b>
              <small>
                A sealed machine on Phala Cloud is up, and its proof checks out: the hardware signed for the code it
                runs, and that code is the one we published. Your memory is locked with a key that only the vault can open,
                and the key of your agent{"\u2019"}s own wallet stays inside it and signs a payment only after you approve it.{" "}
                {tokensEncrypted === true
                  ? "The keys to your apps are still encrypted on our server, with a key the server holds."
                  : "The keys to your apps still sit in this server\u2019s database."}{" "}
                Moving them into the vault is the next step.
              </small>
            </div>
            <a className="pd-btn" href="https://www.playdeck.co/security" target="_blank" rel="noreferrer">
              How it works
            </a>
          </div>
        ) : (
          <div className="vault-seal">
            <span className="vault-seal-ico" aria-hidden="true">
              <LockKeyholeOpen size={17} />
            </span>
            <div>
              <b>Not sealed yet</b>
              <small>
                {tokensEncrypted === true
                  ? "Today the keys to your apps are encrypted on our server, with a key the server holds. That protects a copy of the database. It does not protect them from whoever runs the server."
                  : "Today the keys to your apps are kept in this server\u2019s database, where whoever runs the server can read them."}{" "}
                {vault === undefined
                  ? "Checking the sealed vault\u2026"
                  : !vault?.configured
                    ? "This server has no sealed vault to talk to."
                    : vault.reachable
                      ? "The sealed vault on Phala Cloud did not pass its check just now, so nothing is claimed for it."
                      : "The sealed vault on Phala Cloud is not running right now. While your keys are not in it, it is started for tests and demos and stopped in between. Nothing is claimed for it until it is up and its proof checks out."}
              </small>
            </div>
            <a className="pd-btn" href="https://www.playdeck.co/security" target="_blank" rel="noreferrer">
              How it works
            </a>
          </div>
        )}

        {/* While loading (or before anything is connected) every card reads
            as "Not connected", so keep a single ungrouped list to avoid a
            flash of mis-grouped cards. Once at least one connection exists,
            split into a Connected section and a Not connected section. */}
        {connectedCards.length === 0 ? (
          <section className="connections-section">
            <h2>Apps your agent can use</h2>
            <div className="app-cards-grid">{connectorCards.map((c) => c.card)}</div>
          </section>
        ) : (
          <>
            <section className="connections-section">
              <h2>
                Connected <span>{connectedCards.length}</span>
              </h2>
              <div className="app-cards-grid">{connectedCards.map((c) => c.card)}</div>
            </section>
            {notConnectedCards.length > 0 && (
              <section className="connections-section">
                <h2>
                  Not connected <span>{notConnectedCards.length}</span>
                </h2>
                <div className="app-cards-grid">{notConnectedCards.map((c) => c.card)}</div>
              </section>
            )}
          </>
        )}
      </div>

      <VaultProof userId={user?.id} tokensEncrypted={tokensEncrypted === true} vault={vault} />
    </div>
  );
}

/** Beside the apps: who stands behind the persona on Concordium, and how far the sealing has come. */
function VaultProof({
  userId,
  tokensEncrypted,
  vault,
}: {
  userId: string | undefined;
  tokensEncrypted: boolean;
  vault: VaultStatus | null | undefined;
}) {
  // Undefined while loading. Null when there is no persona yet or the API did not answer: nothing can be claimed.
  const [state, setState] = useState<ConcordiumState | null | undefined>(undefined);

  useEffect(() => {
    if (!userId || !CHAIN_UI) return;
    let cancelled = false;
    getConcordiumState(userId)
      .then((loaded) => {
        if (!cancelled) setState(loaded);
      })
      .catch(() => {
        if (!cancelled) setState(null);
      });
    return () => {
      cancelled = true;
    };
  }, [userId]);

  const verified = state?.status === "pinned";

  return (
    <aside className="vault-proof" aria-label="Proof">
      {CHAIN_UI && (
      <div className="vault-proof-card">
        <h2>On Concordium</h2>
        {state === undefined ? (
          <WaitLine label="Loading" />
        ) : verified && state ? (
          <dl className="pd-kv">
            <div>
              <dt>Owner</dt>
              <dd>
                <code title={state.owner_account ?? undefined}>{shortOf(state.owner_account ?? "", 6)}</code>
                <small className="vault-good">
                  <BadgeCheck size={12} aria-hidden="true" />
                  Stands behind this agent
                </small>
              </dd>
            </div>
            <div>
              <dt>Agent</dt>
              <dd>Agent {state.token_id} in the Agent Registry</dd>
            </div>
            <div>
              <dt>Agent key</dt>
              <dd>Bound to the owner in the Key Registry</dd>
            </div>
          </dl>
        ) : (
          <p>No verified owner stands behind this agent yet, so other agents&rsquo; gates turn its calls away.</p>
        )}
        <Link className="pd-btn" href="/dashboard/settings/identity">
          {verified ? "See the proof" : "Verify your agent"}
        </Link>
      </div>
      )}

      <div className="vault-proof-card">
        <h2>Sealed vault</h2>
        {vault === undefined ? (
          <p>Checking…</p>
        ) : vault === null || !vault.configured ? (
          <p>This server has no sealed vault to talk to.</p>
        ) : !vault.reachable ? (
          // A stopped vault has no proof to show. Four failed checks would read as an alarm, which it is not.
          <p>Not running right now. Its proof is checked again each time it comes up, and shown here.</p>
        ) : (
          <>
            <ul className="vault-checks">
              <VaultCheck ok={vault.reachable && !vault.fake}>
                {vault.fake ? "Running without sealed hardware" : "Running on Phala Cloud, Intel TDX"}
              </VaultCheck>
              <VaultCheck ok={vault.quote_verified === true}>The hardware&rsquo;s signed statement checks out</VaultCheck>
              <VaultCheck ok={vault.bound_to_key === true}>Made for this vault&rsquo;s key, just now</VaultCheck>
              <VaultCheck ok={vault.code_matches === true}>The code is the one we published</VaultCheck>
            </ul>
            <dl className="pd-kv">
              {vault.compose_hash && (
                <div>
                  <dt>Code</dt>
                  <dd>
                    <code title={vault.compose_hash}>{shortOf(vault.compose_hash, 8)}</code>
                  </dd>
                </div>
              )}
              {vault.checked_at && (
                <div>
                  <dt>Checked</dt>
                  <dd>{new Date(vault.checked_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</dd>
                </div>
              )}
              <div>
                <dt>Your keys</dt>
                <dd>
                  {tokensEncrypted
                    ? "Not in the vault yet. Encrypted on our server"
                    : "Not in the vault yet. In this server\u2019s database"}
                </dd>
              </div>
            </dl>
            {!vault.trusted && vault.problem && <p>{vault.problem}</p>}
          </>
        )}
      </div>

      <SealedMemoryCard userId={userId} />

      <div className="vault-proof-card">
        <h2>Receipts</h2>
        <p>
          {CHAIN_UI
            ? "Every call to your agent is written down and anchored on Concordium."
            : "Every call to your agent is written down, each receipt tied to the one before it."}
        </p>
        <Link className="pd-btn" href="/dashboard/receipts">
          Open receipts
        </Link>
      </div>
    </aside>
  );
}

/** How many facts the persona keeps about its owner, each sealed with the owner's key. */
function SealedMemoryCard({ userId }: { userId: string | undefined }) {
  // Undefined while loading. Null when sealed memory is not set up on this server or the API did not answer.
  const [count, setCount] = useState<number | null | undefined>(undefined);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    apiGet<{ available: boolean; facts: unknown[] }>("/api/memory/")
      .then((memory) => {
        if (!cancelled) setCount(memory.available ? memory.facts.length : null);
      })
      .catch((cause: unknown) => {
        // 503 is a server without sealed memory, which the card states; anything else is worth a trace.
        if (!(cause instanceof ApiError && cause.status === 503)) console.error("Loading memory failed", cause);
        if (!cancelled) setCount(null);
      });
    return () => {
      cancelled = true;
    };
  }, [userId]);

  return (
    <div className="vault-proof-card">
      <h2>Memory</h2>
      {count === undefined ? (
        <WaitLine label="Loading" />
      ) : count === null ? (
        <p>Not switched on for this server.</p>
      ) : (
        <p>
          <b className="sm-vault-count">{count}</b> {count === 1 ? "fact" : "facts"} your agent remembers about
          you, each encrypted with your key before it is stored.
        </p>
      )}
      <Link className="pd-btn" href="/dashboard/settings/memory">
        Open memory
      </Link>
    </div>
  );
}

/** One line of the vault's proof, with a tick when it holds. */
function VaultCheck({ ok, children }: { ok: boolean; children: React.ReactNode }) {
  return (
    <li className={ok ? "is-ok" : "is-not"}>
      {ok ? <Check size={13} aria-hidden="true" /> : <X size={13} aria-hidden="true" />}
      <span>{children}</span>
      <span className="sr-only">{ok ? "holds" : "does not hold"}</span>
    </li>
  );
}

interface CardAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  /** Drawn as plain text: a way round the card's main step, not a step of its own. */
  ghost?: boolean;
}

/** Which account the agent holds for an app, said once, under the card's description. */
interface CardAccount {
  /** The name, handle or place connected: "@handle", "Your primary calendar". */
  title: string;
  /** One quiet line under it: when it was last read, or what the agent may do there. */
  detail?: string;
  /** Small text actions that belong to this account, such as reading it again. */
  tools?: CardAction[];
  /** What the agent read, folded until asked for so a card that has read something keeps its neighbours' size. */
  readout?: React.ReactNode;
}

/** A field the card opens on demand, such as LinkedIn's profile link. Its buttons take the footer while open. */
interface CardForm {
  open: boolean;
  inputId: string;
  label: string;
  hint: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  submitLabel: string;
  /** While true the field and its submit button are disabled: a read is starting or already running. */
  busy: boolean;
  onSubmit: () => void;
  onCancel: () => void;
}

interface ConnectorCardProps {
  id: ConnId;
  icon: React.ReactNode;
  name: string;
  connected: boolean;
  /** True while a connected-but-not-yet-ready background job (e.g. a
   *  LinkedIn scrape) is in flight. Shows a distinct amber status instead
   *  of flatly "Not connected", which otherwise reads as a failure. */
  pending?: boolean;
  pendingLabel?: string;
  loading: boolean;
  working: boolean;
  confirming: boolean;
  description: string;
  /** What the connection may do, shown beside the status once connected: "Can edit", "Read only". */
  permission?: string;
  account?: CardAccount;
  /** A message about the last thing tried on this card, such as a read that did not start. */
  notice?: string;
  connectLabel: string;
  /** Why this app cannot be connected on this server yet. Shown where the connect button would be. */
  unavailable?: string;
  /** Note shown above the Confirm button when disconnect would have side-effects. */
  confirmNote: string;
  onConnect: () => void;
  onAskDisconnect: () => void;
  onCancelConfirm: () => void;
  onConfirmDisconnect: () => void;
  /** Footer buttons beside the main one. Without them a connected card offered nothing but Disconnect, so a
   *  connection missing a right (posting) had no in-place fix short of a full disconnect and reconnect. */
  actions?: CardAction[];
  form?: CardForm;
}

function ConnectorCard({
  id,
  icon,
  name,
  connected,
  pending,
  pendingLabel,
  loading,
  working,
  confirming,
  description,
  permission,
  account,
  notice,
  connectLabel,
  unavailable,
  confirmNote,
  onConnect,
  onAskDisconnect,
  onCancelConfirm,
  onConfirmDisconnect,
  actions = [],
  form,
}: ConnectorCardProps) {
  const [readoutOpen, setReadoutOpen] = useState(false);
  const statusText = loading
    ? "Checking…"
    : pending
      ? pendingLabel || "Working…"
      : connected
        ? "Connected"
        : "Not connected";
  const tone = loading ? "is-loading" : pending ? "is-pending" : connected ? "is-on" : "is-off";
  const confirmOpen = confirming && connected;
  const formOpen = !!form?.open && !confirmOpen;
  const formId = form ? `${form.inputId}-form` : undefined;
  const nameId = `app-card-${id}-name`;
  const readoutId = `app-card-${id}-readout`;
  const tools = confirmOpen ? [] : (account?.tools ?? []);
  const canSubmit = !!form && !!form.value.trim() && !form.busy;

  let footer: React.ReactNode;
  if (confirmOpen) {
    footer = (
      <>
        <button type="button" className="pd-btn app-card-ghost" onClick={onCancelConfirm}>
          Cancel
        </button>
        <button type="button" className="pd-btn app-card-danger" onClick={onConfirmDisconnect} disabled={working}>
          {working ? "Disconnecting…" : "Disconnect"}
        </button>
      </>
    );
  } else if (formOpen && form) {
    footer = (
      <>
        <button type="button" className="pd-btn app-card-ghost" onClick={form.onCancel}>
          Cancel
        </button>
        <button type="submit" form={formId} className="pd-btn pd-btn--primary" disabled={!canSubmit}>
          {form.submitLabel}
        </button>
      </>
    );
  } else {
    const extra = actions.map((action) => (
      <button
        key={action.label}
        type="button"
        className={action.ghost ? "pd-btn app-card-ghost" : "pd-btn"}
        onClick={action.onClick}
        disabled={action.disabled || working}
      >
        {action.label}
      </button>
    ));
    footer = connected ? (
      <>
        <button type="button" className="pd-btn app-card-ghost" onClick={onAskDisconnect}>
          Disconnect
        </button>
        {extra}
      </>
    ) : (
      <>
        {extra}
        {unavailable ? (
          <span className="app-card-unavailable">{unavailable}</span>
        ) : (
          <button type="button" className="pd-btn pd-btn--primary" onClick={onConnect} disabled={working}>
            {working ? "Opening…" : connectLabel}
          </button>
        )}
      </>
    );
  }

  return (
    <article className={`app-card ${tone}`} aria-labelledby={nameId}>
      <header className="app-card-head">
        <span className="app-card-ico" aria-hidden="true">{icon}</span>
        <div className="app-card-title">
          <h3 id={nameId}>{name}</h3>
          <div className="app-card-pills">
            <span className="app-pill app-pill--status" aria-live="polite">{statusText}</span>
            {permission && connected && !pending && !loading && <span className="app-pill">{permission}</span>}
          </div>
        </div>
      </header>

      <p className="app-card-desc" title={description}>{description}</p>

      {account && (
        <div className="app-card-account">
          <p className="app-card-who">
            <b>{account.title}</b>
            {account.detail && <span>{account.detail}</span>}
          </p>
          {(tools.length > 0 || (account.readout && !confirmOpen)) && (
            <div className="app-card-tools">
              {account.readout && !confirmOpen && (
                <button
                  type="button"
                  className="app-card-link"
                  aria-expanded={readoutOpen}
                  aria-controls={readoutId}
                  onClick={() => setReadoutOpen((open) => !open)}
                >
                  {readoutOpen ? "Hide what it read" : "What it read"}
                </button>
              )}
              {tools.map((tool) => (
                <button
                  key={tool.label}
                  type="button"
                  className="app-card-link"
                  onClick={tool.onClick}
                  disabled={tool.disabled || working}
                >
                  {tool.label}
                </button>
              ))}
            </div>
          )}
          {readoutOpen && account.readout && !confirmOpen && (
            <div id={readoutId} className="app-card-readout">{account.readout}</div>
          )}
        </div>
      )}

      {notice && !confirmOpen && !formOpen && <p className="app-card-notice">{notice}</p>}
      {confirmOpen && confirmNote && <p className="app-card-confirm">{confirmNote}</p>}

      {formOpen && form && (
        <form
          id={formId}
          className="app-card-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (canSubmit) form.onSubmit();
          }}
        >
          <FieldLabel htmlFor={form.inputId}>{form.label}</FieldLabel>
          <p className="app-card-hint">{form.hint}</p>
          <Input
            id={form.inputId}
            type="text"
            placeholder={form.placeholder}
            value={form.value}
            onChange={(event) => form.onChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") form.onCancel();
            }}
            disabled={form.busy}
            // The field opens only when the person asked for it, so the cursor belongs in it.
            autoFocus
          />
        </form>
      )}

      <footer className="app-card-foot">{footer}</footer>
    </article>
  );
}
