"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { Check, Copy, Link as LinkIcon, MessageCircleQuestion } from "lucide-react";

import { useDashboard } from "@/contexts/DashboardContext";
import { ApiError, apiGet } from "@/lib/api";
import { messageOf } from "@/lib/concordium";
import { clientOrigin } from "@/lib/origin";
import {
  CARD_FIELDS,
  MAX_NOTE,
  MAX_SHARED_FACTS,
  getSharing,
  putSharing,
  type CardField,
  type Sharing,
  type SharingChoice,
} from "@/lib/public-persona";
import { WaitLine } from "@/components/ui/DotGrid";

/** One remembered fact, as GET /api/memory/ gives it. Only the fields this page reads. */
interface Fact {
  id: string;
  fact: string;
}

interface MemoryList {
  available: boolean;
  facts: Fact[];
}

type SaveNote = { tone: "ok" | "fail"; text: string };

const FIELD_WORDS: Record<CardField, string> = {
  name: "Name",
  headline: "Headline",
  bio: "Bio",
};

// GET /api/memory/ lists at most this many facts (sealed_memory.everything). Below it the list is complete, so a
// ticked id missing from it is a fact the owner has since forgotten.
const MEMORY_LIST_LIMIT = 200;
const COPIED_MS = 1800;
const SAVED_MS = 2200;

// The origin of an open page never changes, so there is nothing to listen for.
const subscribeToNothing = () => () => {};
const noOriginOnServer = () => null;

function choiceOf(sharing: Sharing): SharingChoice {
  return { enabled: sharing.enabled, fields: sharing.fields, fact_ids: sharing.fact_ids, note: sharing.note };
}

function sameChoice(a: SharingChoice, b: SharingChoice): boolean {
  return (
    a.enabled === b.enabled &&
    a.note.trim() === b.note.trim() &&
    a.fields.length === b.fields.length &&
    a.fields.every((field) => b.fields.includes(field)) &&
    a.fact_ids.length === b.fact_ids.length &&
    a.fact_ids.every((id) => b.fact_ids.includes(id))
  );
}

function toggled<T>(items: readonly T[], item: T): T[] {
  return items.includes(item) ? items.filter((i) => i !== item) : [...items, item];
}

/** /dashboard/settings/sharing: what anyone with the card's link may ask the persona about. */
export default function SharingPage() {
  const { user } = useDashboard();
  const userId = user?.id;

  const [sharing, setSharing] = useState<Sharing | null>(null);
  const [draft, setDraft] = useState<SharingChoice | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Each press of "Try again" is a new turn. A turn is settled once its answer, or its failure, is in.
  const [turn, setTurn] = useState(0);
  const [settledTurn, setSettledTurn] = useState(-1);

  const [memory, setMemory] = useState<MemoryList | null>(null);
  const [memoryError, setMemoryError] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [saveNote, setSaveNote] = useState<SaveNote | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    getSharing()
      .then((loaded) => {
        if (cancelled) return;
        setSharing(loaded);
        setDraft(choiceOf(loaded));
        setLoadError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        console.error("Loading what your persona shares failed", cause);
        setLoadError(messageOf(cause));
      })
      .finally(() => {
        if (!cancelled) setSettledTurn(turn);
      });
    return () => {
      cancelled = true;
    };
  }, [userId, turn]);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    apiGet<MemoryList>("/api/memory/", { noCache: true })
      .then((loaded) => {
        if (cancelled) return;
        setMemory(loaded);
        setMemoryError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        // 503 means sealed memory is not set up on this server: a state of the page, not a failure.
        if (cause instanceof ApiError && cause.status === 503) {
          setMemory({ available: false, facts: [] });
          return;
        }
        console.error("Loading memory for sharing failed", cause);
        setMemoryError(messageOf(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [userId, turn]);

  const origin = useSyncExternalStore<string | null>(subscribeToNothing, clientOrigin, noOriginOnServer);
  const cardHref = origin && userId ? new URL(`/p/${userId}`, origin).toString() : "";

  const loading = settledTurn !== turn;
  const facts = memory?.available ? memory.facts : [];
  const knownFactIds = new Set(facts.map((fact) => fact.id));
  const isFactListComplete = memory?.available === true && facts.length < MEMORY_LIST_LIMIT;
  // A ticked fact that was forgotten since cannot be shared any more; it is dropped on the next save.
  const liveFactIds = draft
    ? draft.fact_ids.filter((id) => !isFactListComplete || knownFactIds.has(id))
    : [];
  const sharedFactCount = liveFactIds.length;
  const isDirty = sharing !== null && draft !== null && !sameChoice(draft, choiceOf(sharing));

  function edit(change: Partial<SharingChoice>) {
    setDraft((current) => (current ? { ...current, ...change } : current));
    setSaveNote(null);
  }

  async function save() {
    if (!draft || saving) return;
    setSaving(true);
    setSaveNote(null);
    const choice: SharingChoice = {
      ...draft,
      note: draft.note.trim(),
      fact_ids: liveFactIds,
    };
    try {
      const saved = await putSharing(choice);
      setSharing(saved);
      setDraft(choiceOf(saved));
      setSaveNote({ tone: "ok", text: "Saved" });
      window.setTimeout(() => setSaveNote((note) => (note?.tone === "ok" ? null : note)), SAVED_MS);
    } catch (cause) {
      console.error("Saving what your persona shares failed", cause);
      setSaveNote({ tone: "fail", text: `That did not save. ${messageOf(cause)}` });
    } finally {
      setSaving(false);
    }
  }

  async function copyLink() {
    if (!cardHref) return;
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(cardHref);
    } catch (cause) {
      console.error("Copying the card link failed", cause);
      setCopyError("The link did not copy. Try again.");
      return;
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), COPIED_MS);
  }

  return (
    <div className="settings-main sm-page shr-page">
      <div className="settings-header">
        <h1 className="display-s">Ask my replica</h1>
        <p className="body secondary">
          Let anyone with your card&apos;s link ask your replica a question. It answers only from what you pick here,
          and shows where each answer came from.
        </p>
      </div>

      <div className="sm-seal">
        <span className="sm-seal-ico" aria-hidden="true">
          <MessageCircleQuestion size={16} />
        </span>
        <div>
          <b>Nothing else is open to a question</b>
          <small>
            Your mail, calendar, chats and the facts you do not pick stay out of reach. Every answer leaves a receipt
            on your record.
          </small>
        </div>
        <Link className="pd-btn" href="/dashboard/receipts">
          See receipts
        </Link>
      </div>

      {draft === null && loadError === null ? (
        <WaitLine className="shr-quiet" label="Loading" />
      ) : draft === null || sharing === null ? (
        <div className="sm-error" role="alert">
          <span>What your replica shares did not load. {loadError}</span>
          <button type="button" className="pd-btn" onClick={() => setTurn((t) => t + 1)} disabled={loading}>
            Try again
          </button>
        </div>
      ) : (
        <div className="shr-body">
          <section className="you-sec">
            <ul className="you-switches">
              <li>
                <button
                  type="button"
                  role="switch"
                  aria-checked={draft.enabled}
                  className="you-switch"
                  onClick={() => edit({ enabled: !draft.enabled })}
                  disabled={saving}
                >
                  <span>Let anyone ask my replica</span>
                  <span className={draft.enabled ? "you-switch-track is-on" : "you-switch-track"} aria-hidden="true">
                    <span />
                  </span>
                </button>
              </li>
            </ul>
            <p className="you-sub">
              {draft.enabled
                ? "A question box shows on your card. A change applies when you save."
                : "Your card shows no question box. A change applies when you save."}
            </p>
          </section>

          <section className="you-sec">
            <div>
              <h2 className="you-h">From your card</h2>
              <p className="you-sub">
                These are already on your card. Tick the ones your replica may answer from.
              </p>
            </div>
            <ul className="shr-list">
              {CARD_FIELDS.map((field) => {
                const words = sharing.card[field];
                return (
                  <li key={field}>
                    <label className={words ? "shr-row" : "shr-row is-empty"}>
                      <input
                        type="checkbox"
                        checked={draft.fields.includes(field) && Boolean(words)}
                        onChange={() => edit({ fields: toggled(draft.fields, field) })}
                        disabled={saving || !words}
                      />
                      <span className="shr-text">
                        <b>{FIELD_WORDS[field]}</b>
                        <small>{words || "Not filled in. Add it in You."}</small>
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          </section>

          <section className="you-sec">
            <div className="you-sec-head">
              <div>
                <h2 className="you-h">
                  From your memory <span className="you-count">{sharedFactCount} shared</span>
                </h2>
                <p className="you-sub">
                  Facts stay encrypted. Only the ones you tick are opened to answer a question, up to{" "}
                  {MAX_SHARED_FACTS}.
                </p>
              </div>
              <Link className="pd-btn" href="/dashboard/settings/memory">
                Open memory
              </Link>
            </div>
            {memoryError ? (
              <p className="sm-error" role="alert">
                Your memory did not load. {memoryError}
              </p>
            ) : memory === null ? (
              <WaitLine className="shr-quiet" label="Loading" />
            ) : !memory.available ? (
              <p className="shr-quiet">Memory is not switched on for this server.</p>
            ) : facts.length === 0 ? (
              <p className="shr-quiet">Your replica has not remembered anything about you yet.</p>
            ) : (
              <ul className="shr-list shr-list--facts">
                {facts.map((fact) => {
                  const isTicked = draft.fact_ids.includes(fact.id);
                  const isFull = !isTicked && sharedFactCount >= MAX_SHARED_FACTS;
                  return (
                    <li key={fact.id}>
                      <label className="shr-row">
                        <input
                          type="checkbox"
                          checked={isTicked}
                          onChange={() => edit({ fact_ids: toggled(draft.fact_ids, fact.id) })}
                          disabled={saving || isFull}
                        />
                        <span className="shr-text">{fact.fact}</span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="you-sec">
            <div>
              <h2 className="you-h">
                <label htmlFor="shr-note">Anything else people may know</label>
              </h2>
              <p className="you-sub">In your own words, such as what you are open to hearing about.</p>
            </div>
            <textarea
              id="shr-note"
              className="you-textarea"
              value={draft.note}
              onChange={(event) => edit({ note: event.target.value })}
              placeholder="I am hiring two engineers in Lisbon. Happy to talk about open source funding."
              rows={4}
              maxLength={MAX_NOTE}
              disabled={saving}
              aria-describedby="shr-note-count"
            />
            <span id="shr-note-count" className="shr-count">
              {draft.note.length}/{MAX_NOTE}
            </span>
          </section>

          <div className="shr-save">
            <button
              type="button"
              className="pd-btn pd-btn--primary"
              onClick={() => void save()}
              disabled={saving || !isDirty}
            >
              {saving ? "Saving…" : "Save"}
            </button>
            {saveNote && (
              <span className={saveNote.tone === "ok" ? "you-line you-line--ok" : "you-line you-line--fail"} role="status">
                {saveNote.text}
              </span>
            )}
          </div>

          <section className="you-sec">
            <div>
              <h2 className="you-h">Your card&apos;s link</h2>
              <p className="you-sub">
                {sharing.enabled
                  ? "Anyone with this link can ask your replica."
                  : "Questions are off. The link still shows your card."}
              </p>
            </div>
            <div className="shr-link">
              <LinkIcon size={14} aria-hidden="true" />
              <span className="shr-link-text" title={cardHref}>
                {cardHref || "Your card"}
              </span>
              <button type="button" className="pd-btn" onClick={() => void copyLink()} disabled={!cardHref}>
                {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                {copied ? "Copied" : "Copy link"}
              </button>
            </div>
            {copyError && (
              <p className="sm-error" role="alert">
                {copyError}
              </p>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
