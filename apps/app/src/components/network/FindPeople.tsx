"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowUpRight,
  BriefcaseBusiness,
  FlaskConical,
  Handshake,
  Lightbulb,
  Mail,
  MessageCircle,
  Palette,
  Phone,
  RefreshCw,
  Search as SearchIcon,
  Sparkles,
  Users,
  X,
} from "@/components/ui/icons";
import { DotGrid } from "@/components/ui/DotGrid";
import { Button, EmptyState } from "@/components/ui";
import { Face } from "@/components/ui/Face";
import IntroPreviewModal from "@/components/chat/IntroPreviewModal";
import { useDashboard } from "@/contexts/DashboardContext";
import {
  discoverPeople,
  getPeopleMe,
  getPeopleSuggestions,
  refreshPeopleSuggestions,
  sendPeopleIntroduction,
  type PeopleDiscoverResponse,
  type PeopleSuggestionsResponse,
  type SuggestedPerson,
} from "@/lib/people-api";
import type { PersonaHit } from "@/components/chat/types";
import { ApiError } from "@/lib/api";
import { ConcordiumDirectory } from "@/app/dashboard/people/ConcordiumDirectory";
import { CHAIN_UI } from "@/lib/chainUi";

const PRESET_FILTERS = [
  { label: "Founders",    query: "founder" },
  { label: "Engineers",   query: "engineer" },
  { label: "Designers",   query: "designer" },
  { label: "Investors",   query: "investor" },
  { label: "Researchers", query: "research" },
];

const QUICK_STARTS = [
  { label: "Find a cofounder", detail: "builders and operators", query: "founder", icon: BriefcaseBusiness },
  { label: "Talk to investors", detail: "fundraising context", query: "investor", icon: Handshake },
  { label: "Review an idea", detail: "product feedback", query: "product", icon: Lightbulb },
  { label: "Meet designers", detail: "brand and UX people", query: "designer", icon: Palette },
  { label: "Explore research", detail: "papers and labs", query: "research", icon: FlaskConical },
  { label: "Practice outreach", detail: "sales and partnerships", query: "sales", icon: MessageCircle },
];

type PeopleSectionModel = {
  key: string;
  title: string;
  items: PersonaHit[];
  variant?: "compact" | "featured";
};

function buildPeopleSections(results: PersonaHit[]): PeopleSectionModel[] {
  const sections: PeopleSectionModel[] = [
    { key: "for-you", title: "For you", items: results.slice(0, 4), variant: "featured" },
    { key: "featured", title: "Featured", items: results.slice(4, 8) },
    { key: "popular", title: "Popular", items: results.slice(8, 12) },
    { key: "more", title: "More to meet", items: results.slice(12, 24) },
  ];
  return sections.filter((section) => section.items.length > 0);
}

/** Where the list came from, as the end of the line that counts it. */
function sourceLabel(meta: PeopleDiscoverResponse | null): string {
  if (meta?.source === "local_db") return "from this server only";
  return "from the network";
}

/**
 * Looking for people the persona has not met yet: the network search, similar people from the contact database, and
 * any agent registered on Concordium. `lead` sits at the start of the search bar (the page's tabs).
 */
export function FindPeople({ lead }: { lead?: ReactNode }) {
  const { user } = useDashboard();
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [activeQuery, setActiveQuery] = useState("");
  const [results, setResults] = useState<PersonaHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchMeta, setSearchMeta] = useState<PeopleDiscoverResponse | null>(null);
  const [introTarget, setIntroTarget] = useState<PersonaHit | null>(null);
  const [myAgentId, setMyAgentId] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<PeopleSuggestionsResponse | null>(null);
  // The user whose suggestions were last read. Loading lasts until the signed-in user's have come back.
  const [suggestionsLoadedFor, setSuggestionsLoadedFor] = useState<string | null>(null);
  const suggestionsLoading = suggestionsLoadedFor !== user?.id;
  const [suggestionsRefreshing, setSuggestionsRefreshing] = useState(false);
  const [suggestionsError, setSuggestionsError] = useState<string | null>(null);

  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Resolve the current user's agent_id so we can flag "(you)" on the
  // own card and link to its public view instead of starting a thread
  // with yourself. Cached for the page lifetime.
  useEffect(() => {
    if (!user?.id) return;
    let cancelled = false;
    (async () => {
      try {
        const data = await getPeopleMe();
        if (data?.agent_id && !cancelled) setMyAgentId(data.agent_id);
      } catch (cause) {
        // At worst the owner's own card is listed among the people to meet.
        console.warn("the owner's own agent id did not load", cause);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user?.id]);

  // Proactive "Similar people" shortlist — generated in the background
  // (persona creation, LinkedIn scrape, weekly refresh); this just reads
  // whatever was last generated. Independent of the network search above,
  // and errors are swallowed so a QuickEnrich hiccup never degrades the
  // rest of the People page.
  useEffect(() => {
    const userId = user?.id;
    if (!userId) return;
    let cancelled = false;
    getPeopleSuggestions()
      .then((data) => {
        if (!cancelled) setSuggestions(data);
      })
      .catch((cause: unknown) => {
        console.warn("similar people did not load", cause);
        if (!cancelled) setSuggestions(null);
      })
      .finally(() => {
        if (!cancelled) setSuggestionsLoadedFor(userId);
      });
    return () => {
      cancelled = true;
    };
  }, [user?.id]);

  const handleRefreshSuggestions = useCallback(async () => {
    if (suggestionsRefreshing) return;
    setSuggestionsRefreshing(true);
    setSuggestionsError(null);
    try {
      const data = await refreshPeopleSuggestions();
      setSuggestions(data);
    } catch (e) {
      // The refresh answers a cooldown in words, which say when to try again.
      console.error("refreshing suggestions failed", e);
      setSuggestionsError(e instanceof ApiError ? e.message : "The suggestions did not refresh. Try again later.");
    } finally {
      setSuggestionsRefreshing(false);
    }
  }, [suggestionsRefreshing]);

  const runSearch = useCallback(async (q: string) => {
    if (!user?.id) return;
    setLoading(true);
    setError(null);
    setActiveQuery(q);
    // Hard-cap the wait. The backend proxies the Playdeck registry which can
    // be slow or unavailable — without a timeout the UI would sit on
    // "Searching the network…" forever. 8s is enough for the happy path
    // and short enough to surface a useful error.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const data = await discoverPeople(q || "persona", 24, controller.signal);
      setSearchMeta(data);
      if (data.error) {
        setError(data.error);
        setResults([]);
      } else {
        setResults((data.results || []).filter((p) => !!p.agent_id));
      }
    } catch (e) {
      setSearchMeta(null);
      if (e instanceof DOMException && e.name === "AbortError") {
        setError(
          "The network did not answer in time. Try again in a moment.",
        );
      } else {
        setError(e instanceof Error ? e.message : "The search did not work. Try again.");
      }
      setResults([]);
    } finally {
      clearTimeout(timeout);
      setLoading(false);
    }
  }, [user?.id]);

  // Debounced keystroke handler — empty input falls back to a default
  // "persona" query so the page never renders a blank surface.
  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    const q = query.trim();
    const delay = q.length === 0 ? 0 : 300;
    debounceRef.current = setTimeout(() => void runSearch(q), delay);
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [query, runSearch]);

  const myName = useMemo(
    () =>
      user?.user_metadata?.full_name ||
      user?.user_metadata?.name ||
      user?.email?.split("@")[0] ||
      "I",
    [user],
  );

  // Instant local filter for light-speed UX while the debounced API catches up.
  // Falls back to full results when query matches the last completed search.
  // The owner's own card is not somebody to meet. "My card" in the bar opens it.
  const others = useMemo(() => results.filter((p) => p.agent_id !== myAgentId), [results, myAgentId]);
  const ownCardListed = others.length < results.length;

  const displayResults = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q || q === activeQuery.trim().toLowerCase()) return others;
    return others.filter(
      (p) =>
        p.name?.toLowerCase().includes(q) ||
        p.description?.toLowerCase().includes(q),
    );
  }, [others, query, activeQuery]);

  const sections = useMemo(() => buildPeopleSections(displayResults), [displayResults]);
  // The server's count includes the owner's own card when it sent it.
  const listedCount = searchMeta?.count != null ? Math.max(searchMeta.count - (ownCardListed ? 1 : 0), 0) : displayResults.length;

  const sendIntro = useCallback(
    async (message: string): Promise<string> => {
      if (!user || !introTarget) throw new Error("You are signed out. Sign in again.");
      const intro = await sendPeopleIntroduction({
        targetAgentId: introTarget.agent_id,
        targetName: introTarget.name || "Network Agent",
        message,
      });
      const tid = intro.thread_id || intro.thread?.id;
      if (!tid) throw new Error("The conversation did not open. Try again.");
      return tid;
    },
    [user, introTarget],
  );

  const onIntroSent = useCallback(
    (threadId: string) => {
      setIntroTarget(null);
      router.push(`/dashboard/messages?thread=${threadId}`);
    },
    [router],
  );

  return (
    <div className="people-discover-shell">
      {/* One bar: look for someone, or pick one of the usual kinds of people. */}
      <div className="pd-filters people-bar">
        {lead}
        <label className="pd-field">
          <SearchIcon size={14} aria-hidden="true" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search roles, topics, companies or names"
            aria-label="Search the network"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="Clear the search"
              className="pd-field-clear"
            >
              <X size={13} />
            </button>
          )}
        </label>
        <div className="people-presets" aria-label="Suggested searches">
          {PRESET_FILTERS.map((f) => {
            const active = query.trim().toLowerCase() === f.query.toLowerCase();
            return (
              <button
                key={f.label}
                type="button"
                onClick={() => setQuery(active ? "" : f.query)}
                className={`pd-chip${active ? " is-on" : ""}`}
                aria-pressed={active}
              >
                {f.label}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          onClick={() => void runSearch(query.trim())}
          className="pd-btn pd-btn--icon pd-end"
          disabled={loading}
          aria-label="Load the people again"
          title="Load again"
        >
          {loading ? <DotGrid /> : <RefreshCw size={14} aria-hidden="true" />}
        </button>
        {user?.id && (
          <Link href={`/p/${user.id}`} target="_blank" rel="noopener noreferrer" className="pd-btn">
            <ArrowUpRight size={14} aria-hidden="true" />
            My card
          </Link>
        )}
      </div>

      {error && (
        <div className="people-error">
          <span>{error}</span>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void runSearch(query.trim())}
          >
            Search again
          </button>
        </div>
      )}

      {loading && results.length === 0 ? (
        <section className="people-section" aria-busy="true">
          <h2>For you</h2>
          <ul className="people-row people-row-compact">
            {Array.from({ length: 4 }).map((_, i) => (
              <li key={i} className="people-card people-card-skeleton">
                <span className="people-card-avatar-skel" />
                <div className="people-card-body">
                  <span className="people-card-skel-line people-card-skel-name" />
                  <span className="people-card-skel-line people-card-skel-desc" />
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : displayResults.length === 0 ? (
        <EmptyState
          illustration={<Users />}
          title={activeQuery ? "Nobody matched that search." : "Nobody to show yet."}
          body={
            activeQuery
              ? "Try another word, or check back later as more people join."
              : "Share your card so people can find you and your agent."
          }
          action={
            !activeQuery && user?.id ? (
              <Link href={`/p/${user.id}`} target="_blank" rel="noopener noreferrer">
                <Button variant="secondary">Open my public card</Button>
              </Link>
            ) : null
          }
        />
      ) : (
        <>
          <div className="people-count">
            <span>
              {listedCount}{" "}
              {listedCount === 1 ? "person" : "people"}
            </span>
            {displayResults.length < listedCount && (
              <em>showing {displayResults.length}</em>
            )}
            {activeQuery && activeQuery !== "persona" && (
              <em>matching &quot;{activeQuery}&quot;</em>
            )}
            <em>{sourceLabel(searchMeta)}</em>
          </div>

          {sections[0] && (
            <PeopleSection
              title={sections[0].title}
              items={sections[0].items}
              variant={sections[0].variant}
              myAgentId={myAgentId}
              userId={user?.id}
              onIntro={setIntroTarget}
            />
          )}

          {!query.trim() && (
            <SimilarPeopleSection
              suggestions={suggestions}
              loading={suggestionsLoading}
              refreshing={suggestionsRefreshing}
              error={suggestionsError}
              onRefresh={handleRefreshSuggestions}
            />
          )}

          <QuickStarts onPick={setQuery} />

          {sections.slice(1).map((section) => (
            <PeopleSection
              key={section.key}
              title={section.title}
              items={section.items}
              variant={section.variant}
              myAgentId={myAgentId}
              userId={user?.id}
              onIntro={setIntroTarget}
            />
          ))}
        </>
      )}

      {CHAIN_UI && <ConcordiumDirectory />}

      {introTarget && (
        <IntroPreviewModal
          target={introTarget}
          myName={myName}
          onClose={() => setIntroTarget(null)}
          onSent={onIntroSent}
          send={sendIntro}
        />
      )}
    </div>
  );
}

function PeopleSection({
  title,
  items,
  variant = "compact",
  myAgentId,
  userId,
  onIntro,
}: {
  title: string;
  items: PersonaHit[];
  variant?: "compact" | "featured";
  myAgentId: string | null;
  userId: string | undefined;
  onIntro: (hit: PersonaHit) => void;
}) {
  if (!items.length) return null;
  return (
    <section className="people-section">
      <div className="people-section-head">
        <h2>{title}</h2>
        <span>{items.length}</span>
      </div>
      <ul className={`people-row ${variant === "featured" ? "people-row-featured" : ""}`}>
        {items.map((p) => (
          <PeopleCard
            key={`${title}-${p.agent_id}`}
            hit={p}
            featured={variant === "featured"}
            isMe={p.agent_id === myAgentId}
            userId={userId}
            onIntro={onIntro}
          />
        ))}
      </ul>
    </section>
  );
}

function PeopleCard({
  hit,
  featured,
  isMe,
  userId,
  onIntro,
}: {
  hit: PersonaHit;
  featured: boolean;
  isMe: boolean;
  userId: string | undefined;
  onIntro: (hit: PersonaHit) => void;
}) {
  const name = hit.name || "Someone on the network";
  const profileHref = isMe && userId ? `/p/${userId}` : `/p/${hit.agent_id}`;
  return (
    <li className={`people-card ${featured ? "people-card-featured" : ""}`}>
      <Link
        href={profileHref}
        target="_blank"
        rel="noopener noreferrer"
        className="people-card-link"
        aria-label={`View ${name}'s profile`}
      >
        <Face seed={hit.agent_id} name={name} src={hit.avatar_url} size={64} />
        <div className="people-card-body">
          <div className="people-card-name-row">
            <span className="people-card-name">{name}</span>
            {isMe && <span className="people-card-you">you</span>}
          </div>
          {hit.description ? (
            <p className="people-card-desc">{hit.description}</p>
          ) : (
            <p className="people-card-desc people-card-desc-empty">No bio yet.</p>
          )}
        </div>
      </Link>
      <div className="people-card-cta-wrap">
        {isMe && userId ? (
          <Link
            href={`/p/${userId}`}
            target="_blank"
            rel="noopener noreferrer"
            className="people-card-cta"
          >
            <ArrowUpRight size={14} strokeWidth={1.8} />
            View card
          </Link>
        ) : !isMe ? (
          <button
            type="button"
            className="people-card-cta"
            onClick={() => onIntro(hit)}
            disabled={!userId}
          >
            <MessageCircle size={14} strokeWidth={1.8} />
            Say hi
          </button>
        ) : null}
      </div>
    </li>
  );
}

function SimilarPeopleSection({
  suggestions,
  loading,
  refreshing,
  error,
  onRefresh,
}: {
  suggestions: PeopleSuggestionsResponse | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  onRefresh: () => void;
}) {
  // QuickEnrich isn't configured for this deployment — nothing to show, ever.
  if (suggestions?.status === "skipped") return null;

  const sections = (suggestions?.sections || []).filter((s) => s.items.length > 0);
  // Loading for the first time ever (nothing generated yet) — show a
  // one-line skeleton instead of the section just popping in later.
  const findingFirstBatch = loading && !suggestions;

  if (!findingFirstBatch && sections.length === 0) return null;

  const canRefresh = suggestions?.can_refresh ?? true;
  const cooldownMinutes = Math.max(1, Math.ceil((suggestions?.cooldown_seconds || 0) / 60));

  return (
    <section className="people-section people-suggest-section">
      <div className="people-suggest-head">
        <div className="people-suggest-heading">
          <Sparkles size={16} strokeWidth={1.8} />
          <h2>Similar people</h2>
          <span className="people-suggest-tag">From the contact database</span>
        </div>
        <button
          type="button"
          onClick={onRefresh}
          disabled={refreshing || !canRefresh}
          className="people-toolbar-icon"
          title={
            refreshing
              ? "Refreshing…"
              : canRefresh
                ? "Refresh suggestions"
                : `You can refresh again in about ${cooldownMinutes} min`
          }
          aria-label="Refresh similar people"
        >
          <RefreshCw className={refreshing ? "is-spinning" : ""} size={15} strokeWidth={1.8} />
        </button>
      </div>

      {error && <div className="people-suggest-error">{error}</div>}

      {findingFirstBatch ? (
        <p className="people-suggest-placeholder">Finding people like you…</p>
      ) : (
        sections.map((section) => (
          <div key={section.key} className="people-suggest-subrow">
            <div className="people-suggest-subrow-head">
              <h3>{section.title}</h3>
              {section.reason && <p>{section.reason}</p>}
            </div>
            <ul className="people-row people-row-compact">
              {section.items.map((person, i) => (
                <SuggestedPersonCard
                  key={`${section.key}-${person.linkedin_url || person.name || i}`}
                  person={person}
                />
              ))}
            </ul>
          </div>
        ))
      )}
    </section>
  );
}

function SuggestedPersonCard({ person }: { person: SuggestedPerson }) {
  const name =
    person.name ||
    [person.first_name, person.last_name].filter(Boolean).join(" ") ||
    "Someone in the database";
  const roleLine = [person.title, person.company_name].filter(Boolean).join(" · ");
  const locationLine = [person.city || person.locality, person.country]
    .filter(Boolean)
    .join(", ");

  return (
    <li className="people-card people-suggest-card">
      <div className="people-suggest-card-main">
        <Face seed={person.linkedin_url || name} name={name} size={64} />
        <div className="people-card-body">
          <div className="people-card-name-row">
            <span className="people-card-name">{name}</span>
          </div>
          {roleLine ? (
            <p className="people-card-desc">{roleLine}</p>
          ) : (
            <p className="people-card-desc people-card-desc-empty">No title on file.</p>
          )}
          {(locationLine || person.has_email || person.has_phone) && (
            <div className="people-suggest-meta">
              {locationLine && <span>{locationLine}</span>}
              {person.has_email && (
                <span className="people-badge" title="Email on file">
                  <Mail size={11} strokeWidth={2} />
                  Email
                </span>
              )}
              {person.has_phone && (
                <span className="people-badge" title="Phone on file">
                  <Phone size={11} strokeWidth={2} />
                  Phone
                </span>
              )}
            </div>
          )}
        </div>
      </div>
      <div className="people-card-cta-wrap">
        {person.linkedin_url && (
          <a
            href={person.linkedin_url}
            target="_blank"
            rel="noopener noreferrer"
            className="people-card-cta"
          >
            <ArrowUpRight size={14} strokeWidth={1.8} />
            LinkedIn
          </a>
        )}
      </div>
    </li>
  );
}

function QuickStarts({ onPick }: { onPick: (query: string) => void }) {
  return (
    <section className="people-section">
      <h2>Try these</h2>
      <ul className="people-quick-grid">
        {QUICK_STARTS.map((item) => {
          const Icon = item.icon;
          return (
            <li key={item.label}>
              <button type="button" onClick={() => onPick(item.query)} className="people-quick-card">
                <span className="people-quick-icon">
                  <Icon size={18} strokeWidth={1.8} />
                </span>
                <span>
                  <strong>{item.label}</strong>
                  <small>{item.detail}</small>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
