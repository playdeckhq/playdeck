"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Check, CircleAlert, Plus } from "@/components/ui/icons";
import { DotGrid, WaitLine } from "./ui/DotGrid";

import { useDashboard } from "@/contexts/DashboardContext";
import { apiGet, apiPatch } from "@/lib/api";

interface BriefState {
  content?: string;
  fallback_description?: string;
}

export default function BriefPanel() {
  const { user } = useDashboard();
  const [brief, setBrief] = useState<BriefState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchBrief = async () => {
    if (!user?.id) return;
    try {
      const data = await apiGet<BriefState>(`/api/persona/${user.id}/brief`);
      setBrief(data);
    } catch (err) {
      console.error("Loading the playbook failed", err);
      setError("Your playbook did not load. Reload the page to try again.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (user?.id) fetchBrief();
  }, [user?.id]);

  if (loading) {
    return (
      <div className="pb">
        <WaitLine className="pd-empty" label="Loading your playbook" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="pb">
        <p className="pd-empty" role="alert">
          {error}
        </p>
      </div>
    );
  }

  if (!brief) {
    return null;
  }

  return <BriefEditor brief={brief} onSaved={fetchBrief} />;
}

const DEFAULT_TEMPLATE = `What I am working on


Who I would like to meet


What I am avoiding right now
Recruiters, fundraising calls, and so on.

Anything else my agent should know
`;

// Lines to start from, one for each heading of the outline and one that shows the to-do form. They are examples
// of what a playbook says, so each is something the agent reads as guidance, not a rule it enforces.
const STARTER_LINES: readonly string[] = [
  "I am building a booking tool for small design studios.",
  "I would like to meet people who run a studio of five to twenty.",
  "No recruiters or fundraising calls right now.",
  "Offer afternoons first. Mornings are for deep work.",
  "Keep my replies short and plain.",
  "- [ ] Follow up with Dana about the launch plan",
];

/** The draft with one more line at its end, on a line of its own. */
function withLine(draft: string, line: string): string {
  const kept = draft.trimEnd();
  return kept.length === 0 ? `${line}\n` : `${kept}\n${line}\n`;
}

function BriefEditor({
  brief,
  onSaved,
}: {
  brief: BriefState;
  onSaved: () => Promise<void>;
}) {
  const { user } = useDashboard();
  const rawInitial = normalizeContent(
    brief.content && brief.content.length > 0
      ? brief.content
      : brief.fallback_description || "",
  );
  // An empty playbook starts from the outline, so the page is never blank. The outline is only on screen:
  // nothing is kept until the person saves.
  const initial = rawInitial.trim().length === 0 ? DEFAULT_TEMPLATE : rawInitial;
  const startedFromTemplate = rawInitial.trim().length === 0;
  const [draft, setDraft] = useState(initial);
  const [savedSnapshot, setSavedSnapshot] = useState(rawInitial);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const dirty = draft !== savedSnapshot;

  const draftRef = useRef(draft);
  draftRef.current = draft;
  const savedSnapshotRef = useRef(savedSnapshot);
  savedSnapshotRef.current = savedSnapshot;

  const handleSave = useCallback(async () => {
    if (!user?.id) return;
    const content = draftRef.current;
    if (content === savedSnapshotRef.current) return;
    setSaving(true);
    setSaveError(null);
    try {
      await apiPatch(`/api/persona/${user.id}/brief`, { content });
      setSavedSnapshot(content);
      setSavedAt(Date.now());
      void onSaved();
    } catch (err) {
      console.error("Saving the playbook failed", err);
      setSaveError("Your playbook did not save. Try again in a moment.");
    } finally {
      setSaving(false);
    }
  }, [user?.id, onSaved]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "s") {
        e.preventDefault();
        setSaveError(null);
        void handleSave();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleSave]);

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = ""; // Chrome requires a non-empty string
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  return (
    <div className="pb">
      {/* The top bar names the page. This bar says whether what is typed has been saved. */}
      <div className="pd-filters">
        <SaveStatus
          saving={saving}
          dirty={dirty}
          savedAt={savedAt}
          initialIsSynced={!!brief.content && brief.content.length > 1}
          startedFromBio={!brief.content && !startedFromTemplate}
          hasError={!!saveError}
        />
        <button
          type="button"
          className="pd-btn pd-btn--primary"
          onClick={() => {
            setSaveError(null);
            void handleSave();
          }}
          disabled={!dirty || saving}
        >
          {saving ? "Saving" : saveError ? "Try again" : "Save"}
        </button>
      </div>
      <div className="pb-shell">
        <div className="pb-main">
          {saveError && (
            <p className="pb-error" role="alert">
              {saveError}
            </p>
          )}

          <span className="pb-label" aria-hidden="true">
            Your playbook
          </span>
          <div className="pb-paper">
            <textarea
              ref={textareaRef}
              className="pb-text"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              aria-label="Your playbook"
              placeholder="Start typing. A few honest lines are enough: what you are working on, who you would like to meet, what to skip."
            />
          </div>

          {startedFromTemplate && draft === DEFAULT_TEMPLATE && (
            <div className="pb-outline">
              <span>This is a starting outline. Fill it in, or clear it and write your own.</span>
              <button
                type="button"
                className="pd-btn"
                onClick={() => {
                  setDraft("");
                  textareaRef.current?.focus();
                }}
              >
                Clear the outline
              </button>
            </div>
          )}

          <p className="pb-note">
            Nothing is kept until you press Save, or Cmd+S (Ctrl+S on Windows). A line like &ldquo;- [ ] follow up
            with X&rdquo; becomes a to-do.
          </p>
        </div>

        <aside className="pb-ideas" aria-labelledby="pb-ideas-title">
          <h2 id="pb-ideas-title">Lines to start from</h2>
          <p>Add one, then make it yours. Your agent works from this page.</p>
          <ul>
            {STARTER_LINES.map((line) => (
              <li key={line}>
                <button
                  type="button"
                  onClick={() => {
                    setDraft((current) => withLine(current === DEFAULT_TEMPLATE ? "" : current, line));
                    textareaRef.current?.focus();
                  }}
                >
                  <Plus size={13} aria-hidden="true" />
                  <span>{line}</span>
                </button>
              </li>
            ))}
          </ul>
          <p className="pb-ideas-rules">
            For what it may never do alone, <Link href="/dashboard/brief/rules">set a rule</Link>.
          </p>
        </aside>
      </div>
    </div>
  );
}

function SaveStatus({
  saving,
  dirty,
  savedAt,
  initialIsSynced,
  startedFromBio,
  hasError,
}: {
  saving: boolean;
  dirty: boolean;
  savedAt: number | null;
  initialIsSynced: boolean;
  startedFromBio: boolean;
  hasError: boolean;
}) {
  const [, force] = useState(0);
  useEffect(() => {
    if (!savedAt) return;
    const id = setInterval(() => force((n) => n + 1), 30_000);
    return () => clearInterval(id);
  }, [savedAt]);

  let label: string;
  let tone: "muted" | "active" | "saved" | "error" = "muted";
  if (hasError) {
    label = "Not saved";
    tone = "error";
  } else if (saving) {
    label = "Saving";
    tone = "active";
  } else if (dirty) {
    label = "Not saved yet";
  } else if (savedAt) {
    label = `Saved ${relativeTime(savedAt)}`;
    tone = "saved";
  } else if (initialIsSynced) {
    label = "Saved";
    tone = "saved";
  } else if (startedFromBio) {
    // The box opens on the persona's bio, which reads like a saved playbook; it is only a start.
    label = "Started from your bio, not saved yet";
  } else {
    label = "Nothing saved yet";
  }

  return (
    <span className={`pb-state pd-end is-${tone}`} role="status" aria-live="polite">
      {tone === "error" && <CircleAlert size={14} aria-hidden="true" />}
      {tone === "active" && <DotGrid />}
      {tone === "saved" && <Check size={14} aria-hidden="true" />}
      {label}
    </span>
  );
}

function normalizeContent(s: string): string {
  // A lone newline counts as empty, so an untouched playbook does not open as "Not saved yet".
  return s === "\n" ? "" : s;
}

function relativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  // The line is redrawn every 30 seconds, so anything finer than a minute would be stale on screen.
  if (diffSec < 60) return "just now";
  const min = Math.round(diffSec / 60);
  if (min < 60) return `${min} min ago`;
  const hr = Math.round(min / 60);
  return `${hr} ${hr === 1 ? "hour" : "hours"} ago`;
}
