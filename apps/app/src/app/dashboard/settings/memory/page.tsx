"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { LockKeyhole, Search, X } from "@/components/ui/icons";

import CorrectFact from "@/components/learned/CorrectFact";
import FactSource from "@/components/learned/FactSource";
import { EmptyState } from "@/components/ui";
import YourVoice from "@/components/YourVoice";
import { useDashboard } from "@/contexts/DashboardContext";
import { ApiError, apiDelete, apiGet, apiPost, invalidate } from "@/lib/api";
import { messageOf } from "@/lib/concordium";
import { CHAIN_UI } from "@/lib/chainUi";

/** One remembered fact. The text is opened for the owner only; the database holds it as ciphertext. */
interface Fact {
  id: string;
  fact: string;
  sha256: string;
  created_at: string | null;
  updated_at: string | null;
  /** How close the fact is to a search, 0 to 1. Null outside a search. */
  score: number | null;
  source: "chat" | "you" | string;
  /** The part of the owner's message the fact came from. */
  source_excerpt: string | null;
  conversation_id: string | null;
  message_id: string | null;
  corrects: string | null;
  /** Which key sealed the fact: the owner's vault-held key, or the server's while it moves into the vault. */
  sealed_by: "vault" | "server";
}

interface MemoryList {
  available: boolean;
  facts: Fact[];
}

/** The answer to the last search that came back, kept with the words it was for. */
interface Found {
  term: string;
  facts: Fact[];
  error: string | null;
}

// The API refuses longer facts, so the box stops at the same length.
const MAX_FACT = 280;
// Long enough that a search is not sent for every key pressed.
const SEARCH_DELAY_MS = 300;
const SKELETON_ROWS = 4;

const FULL_DATE = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "long",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

function timeAgo(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(ms)) return "";
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"} ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} hour${h === 1 ? "" : "s"} ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d} day${d === 1 ? "" : "s"} ago`;
  const mo = Math.floor(d / 30);
  if (mo < 12) return `${mo} month${mo === 1 ? "" : "s"} ago`;
  const y = Math.floor(mo / 12);
  return `${y} year${y === 1 ? "" : "s"} ago`;
}

function countWords(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** /dashboard/settings/memory: the facts the persona keeps about its owner, sealed with the owner's key. */
export default function MemoryPage() {
  const { user } = useDashboard();
  const userId = user?.id;

  const [memory, setMemory] = useState<MemoryList | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Each press of "Try again" is a new turn. A turn is settled once its answer, or its failure, is in.
  const [turn, setTurn] = useState(0);
  const [settledTurn, setSettledTurn] = useState(-1);

  const [draft, setDraft] = useState("");
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<Found | null>(null);
  // Facts forgotten on this visit, hidden at once while the API is asked and shown again if it says no.
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set());
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    apiGet<MemoryList>("/api/memory/", { noCache: true })
      .then((loaded) => {
        if (cancelled) return;
        setMemory(loaded);
        setLoadError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        // 503 means sealed memory is not set up on this server: a state of the page, not a failure.
        if (cause instanceof ApiError && cause.status === 503) {
          setMemory({ available: false, facts: [] });
          setLoadError(null);
          return;
        }
        console.error("Loading memory failed", cause);
        setLoadError(messageOf(cause));
      })
      .finally(() => {
        if (!cancelled) setSettledTurn(turn);
      });
    return () => {
      cancelled = true;
    };
  }, [userId, turn]);

  const available = memory?.available === true;
  const term = query.trim();

  useEffect(() => {
    if (term === "" || !available) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      apiGet<{ facts: Fact[] }>(`/api/memory/search?q=${encodeURIComponent(term)}`, { noCache: true })
        .then((result) => {
          if (!cancelled) setFound({ term, facts: result.facts, error: null });
        })
        .catch((cause: unknown) => {
          if (cancelled) return;
          console.error("Searching memory failed", cause);
          setFound({ term, facts: [], error: messageOf(cause) });
        });
    }, SEARCH_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [term, available]);

  const loading = settledTurn !== turn;
  const searching = term !== "" && found?.term !== term;
  const kept = (memory?.facts ?? []).filter((fact) => !gone.has(fact.id));
  // While a new search is on its way, the last answer stays on screen, dimmed, rather than blinking out.
  const shown = term === "" ? kept : (found?.facts ?? []).filter((fact) => !gone.has(fact.id));
  const searchError = term !== "" && found?.term === term ? found.error : null;

  async function remember(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = draft.trim();
    if (text === "" || adding) return;
    setAdding(true);
    setNotice(null);
    try {
      const { fact } = await apiPost<{ fact: Fact }>("/api/memory/", { fact: text });
      invalidate("/api/memory/");
      setMemory((current) =>
        current ? { ...current, facts: [fact, ...current.facts.filter((f) => f.id !== fact.id)] } : current,
      );
      setDraft("");
    } catch (cause) {
      console.error("Adding a fact failed", cause);
      setNotice(`That fact was not added. ${messageOf(cause)}`);
    } finally {
      setAdding(false);
    }
  }

  function corrected(old: Fact, fact: Fact) {
    setEditing(null);
    const swap = (facts: Fact[]) => facts.map((item) => (item.id === old.id ? fact : item));
    setMemory((current) => (current ? { ...current, facts: swap(current.facts) } : current));
    setFound((current) => (current ? { ...current, facts: swap(current.facts) } : current));
  }

  async function forget(fact: Fact) {
    setNotice(null);
    setGone((current) => new Set(current).add(fact.id));
    try {
      await apiDelete(`/api/memory/${encodeURIComponent(fact.id)}`);
      invalidate("/api/memory/");
    } catch (cause) {
      console.error("Forgetting a fact failed", cause);
      setGone((current) => {
        const next = new Set(current);
        next.delete(fact.id);
        return next;
      });
      setNotice(`That fact was not forgotten. ${messageOf(cause)}`);
    }
  }

  // "Sealed" is said only of facts the vault holds the key for. The rest are encrypted under a key the server holds.
  const inVault = memory?.available ? memory.facts.filter((fact) => fact.sealed_by === "vault").length : 0;
  const sealedWords =
    inVault === 0 ? "Encrypted on our server" : inVault === memory?.facts.length ? "Sealed by the vault" : "Moving into the vault";

  return (
    <div className="settings-main sm-page">
      <div className="settings-header">
        <h1 className="display-s">Memory</h1>
        <p className="body secondary">
          Your agent remembers facts about you from your chats, each with the words it came from. You can correct
          or forget any of them in one click.
        </p>
      </div>

      <div className="sm-seal">
        <span className="sm-seal-ico" aria-hidden="true">
          <LockKeyhole size={16} />
        </span>
        <div>
          <b>{sealedWords}</b>
          <small>
            Each fact is encrypted with your key before it is stored, so the database holds only ciphertext. Every
            time your agent remembers or forgets something, a receipt goes on your record
            {CHAIN_UI ? ", anchored on Concordium." : "."}
          </small>
        </div>
        <Link className="pd-btn" href="/dashboard/receipts">
          See receipts
        </Link>
      </div>

      {memory === null && loadError === null ? (
        <SkeletonList />
      ) : memory === null ? (
        <div className="sm-error" role="alert">
          <span>Your memory did not load. {loadError}</span>
          <button type="button" className="pd-btn" onClick={() => setTurn((t) => t + 1)} disabled={loading}>
            Try again
          </button>
        </div>
      ) : !memory.available ? (
        <EmptyState
          title="Memory is not switched on for this server"
          body="When it is, the facts your agent learns about you in chat are kept here, encrypted with your key, and you can add or forget them yourself."
        />
      ) : (
        <>
          <form className="sm-add" onSubmit={(event) => void remember(event)}>
            <label className="pd-field sm-add-field">
              <span className="sr-only">Add a fact</span>
              <input
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                placeholder="Add a fact, such as “I prefer calls after 2pm”"
                maxLength={MAX_FACT}
                disabled={adding}
                aria-describedby="sm-add-count"
              />
              <span id="sm-add-count" className="sm-count">
                {draft.length > 0 ? `${draft.length}/${MAX_FACT}` : ""}
              </span>
            </label>
            <button type="submit" className="pd-btn pd-btn--primary" disabled={adding || draft.trim() === ""}>
              {adding ? "Adding…" : "Remember"}
            </button>
          </form>

          {notice && (
            <p className="sm-error" role="alert">
              {notice}
            </p>
          )}

          <div className="sm-bar">
            <label className="pd-field">
              <Search size={14} aria-hidden="true" />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search your memory"
                aria-label="Search your memory"
                maxLength={200}
              />
              {query !== "" && (
                <button
                  type="button"
                  className="pd-field-clear"
                  onClick={() => setQuery("")}
                  aria-label="Clear the search"
                >
                  <X size={11} aria-hidden="true" />
                </button>
              )}
            </label>
            <span className="sm-total" aria-live="polite">
              {term === ""
                ? countWords(kept.length, "fact", "facts")
                : searching
                  ? "Searching…"
                  : countWords(shown.length, "match", "matches")}
            </span>
          </div>

          {searchError ? (
            <p className="sm-error" role="alert">
              The search did not finish. {searchError}
            </p>
          ) : searching && shown.length === 0 ? (
            <SkeletonList />
          ) : shown.length === 0 && term !== "" && !searching ? (
            <p className="sm-none">Nothing in your memory matches &ldquo;{term}&rdquo;.</p>
          ) : shown.length === 0 && term === "" ? (
            <EmptyState
              title="Nothing remembered yet"
              body="Tell your agent about yourself in chat, such as what you are working on or how you like to be reached, and it keeps what matters here. You can also add a fact above."
            />
          ) : (
            <ul className={`sm-list${searching ? " is-busy" : ""}`} aria-busy={searching}>
              {shown.map((fact) => (
                <FactRow
                  key={fact.id}
                  fact={fact}
                  editing={editing === fact.id}
                  onEdit={() => setEditing(fact.id)}
                  onCancel={() => setEditing(null)}
                  onCorrected={(next) => corrected(fact, next)}
                  onForget={() => void forget(fact)}
                />
              ))}
            </ul>
          )}
        </>
      )}

      <YourVoice />
    </div>
  );
}

function FactRow({
  fact,
  editing,
  onEdit,
  onCancel,
  onCorrected,
  onForget,
}: {
  fact: Fact;
  editing: boolean;
  onEdit: () => void;
  onCancel: () => void;
  onCorrected: (fact: Fact) => void;
  onForget: () => void;
}) {
  const at = fact.created_at ?? fact.updated_at;
  const when = at ? timeAgo(at) : "";
  if (editing) {
    return (
      <li className="sm-row">
        <div className="sm-main">
          <CorrectFact
            id={fact.id}
            fact={fact.fact}
            onCorrected={(next) => onCorrected({ ...next, score: null })}
            onCancel={onCancel}
          />
        </div>
      </li>
    );
  }
  return (
    <li className="sm-row">
      <div className="sm-main">
        <p className="sm-fact">{fact.fact}</p>
        <FactSource source={fact.source} excerpt={fact.source_excerpt} at={null} />
        <div className="sm-meta">
          {at && when && (
            <time dateTime={at} title={FULL_DATE.format(new Date(at))}>
              {when}
            </time>
          )}
          <span
            className="sm-print"
            title="The first characters of this fact's SHA-256 fingerprint. The receipt for remembering it carries the same fingerprint, so you can match the two."
          >
            Fingerprint <code>{fact.sha256.slice(0, 10)}</code>
          </span>
          <span className={fact.sealed_by === "vault" ? "lrn-sealed is-vault" : "lrn-sealed"}>
            {fact.sealed_by === "vault" ? "Sealed by the vault" : "Encrypted on our server"}
          </span>
        </div>
      </div>
      <div className="lrn-actions">
        <button type="button" className="pd-btn" onClick={onEdit} aria-label={`Correct: ${fact.fact}`}>
          Correct
        </button>
        <button type="button" className="pd-btn sm-forget" onClick={onForget} aria-label={`Forget: ${fact.fact}`}>
          Forget
        </button>
      </div>
    </li>
  );
}

function SkeletonList() {
  return (
    <ul className="sm-list sm-skeleton" aria-busy="true" aria-label="Loading your memory">
      {Array.from({ length: SKELETON_ROWS }, (_, i) => (
        <li key={i} className="sm-row">
          <div className="sm-main">
            <span className="sm-bone" style={{ width: `${72 - i * 11}%` }} />
            <span className="sm-bone sm-bone--meta" />
          </div>
        </li>
      ))}
    </ul>
  );
}
