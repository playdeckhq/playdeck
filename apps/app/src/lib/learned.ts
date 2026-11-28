/**
 * What the persona learned from its owner: lessons about how they write, facts about them with the message each came
 * from, and how all of it is sealed. Served by /api/learned (services/api/api/learned.py).
 *
 * Also the "Learned" moment after an edited approval: the server stores a new lesson a second or two after the
 * approval answers, so `watchForLessons` asks a few times and hands what it finds to the toaster on screen.
 */
import { apiGet, apiPatch, apiPost, invalidate } from "./api";

export type LessonStatus = "proposed" | "kept" | "removed";
export type SealedBy = "vault" | "server";

export interface LessonExample {
  /** What the draft said. */
  before: string;
  /** What the owner sent instead. Empty when they cut it. */
  after: string;
}

export interface Lesson {
  /** Null before the server stores lessons: the lesson is shown read-only. */
  id: string | null;
  rule: string;
  status: LessonStatus;
  text: string;
  examples: LessonExample[];
  /** How many of the owner's approvals show it. */
  evidence: number;
  first_seen: string | null;
  last_seen: string | null;
  decided_at: string | null;
  sealed_by: SealedBy | null;
}

export interface LearnedFact {
  id: string;
  fact: string;
  sha256: string;
  created_at: string | null;
  updated_at: string | null;
  source: string;
  /** The part of the owner's message the fact came from. */
  source_excerpt: string | null;
  conversation_id: string | null;
  message_id: string | null;
  /** The fact this one replaced, when the owner corrected it. */
  corrects: string | null;
  sealed_by: SealedBy;
}

export interface ReplacedFact {
  id: string;
  fact: string;
  sha256: string;
  replaced_with: string;
  replaced_by: string | null;
  valid_from: string | null;
  valid_to: string | null;
  source: string;
  source_excerpt: string | null;
}

export type TimelineKind = "lesson" | "fact" | "correction" | "forget" | "edit";

export interface WeekCounts {
  lessons_new: number;
  lessons_kept: number;
  facts_new: number;
  facts_corrected: number;
  facts_forgotten: number;
  drafts_edited: number;
}

export interface Sealing {
  facts: number;
  by_vault: number;
  by_server: number;
  /** New memory is being sealed under the owner's vault-held key right now. */
  vault_holds_key: boolean;
}

interface WeekBase {
  since: string;
  until: string;
}

export type Week =
  | (WeekBase & {
      available: false;
      /** The owner wiped their persona in the vault: memory is off, nothing is kept or opened. */
      wiped: boolean;
    })
  | (WeekBase & {
      available: true;
      /** False until the server can store lessons; Keep and Remove wait for it. */
      lessons_ready: boolean;
      lessons: Lesson[];
      facts: { new: LearnedFact[]; corrected: ReplacedFact[] };
      counts: WeekCounts;
      timeline: { at: string; kind: TimelineKind }[];
      sealing: Sealing;
    });

export function getWeek(): Promise<Week> {
  return apiGet<Week>("/api/learned/week", { noCache: true });
}

export async function decideLesson(id: string, status: "kept" | "removed"): Promise<Lesson> {
  const { lesson } = await apiPatch<{ lesson: Lesson }>(`/api/learned/lessons/${encodeURIComponent(id)}`, { status });
  invalidate("/api/voice/");
  return lesson;
}

export async function correctFact(
  id: string,
  fact: string,
): Promise<{ fact: LearnedFact; replaced: { id: string; fact: string; sha256: string } }> {
  const result = await apiPost<{ fact: LearnedFact; replaced: { id: string; fact: string; sha256: string } }>(
    `/api/learned/facts/${encodeURIComponent(id)}/correct`,
    { fact },
  );
  invalidate("/api/memory/");
  return result;
}

/** How a fact's source reads: "You said in chat", "You added this", "From LinkedIn". */
export function sourceLabel(source: string): string {
  if (source === "chat") return "You said in chat";
  if (source === "you") return "You added this";
  const apps: Record<string, string> = { github: "GitHub", linkedin: "LinkedIn", twitter: "X" };
  return `From ${apps[source] ?? source.charAt(0).toUpperCase() + source.slice(1)}`;
}

// ── The "Learned" toast ──────────────────────────────────────────────

type Listener = (lessons: Lesson[]) => void;
const listeners: Listener[] = [];
// Lessons already shown on this visit, so a later approval does not announce them again.
const announced = new Set<string>();

/** Show learned lessons here. Only the newest toaster on screen shows them, so two never stack. */
export function onLessonsLearned(listener: Listener): () => void {
  listeners.push(listener);
  return () => {
    const at = listeners.indexOf(listener);
    if (at >= 0) listeners.splice(at, 1);
  };
}

// The server stores a lesson after it has sealed the approved draft, which waits on the embedding model: usually
// within two seconds, rarely past ten.
const WATCH_DELAYS_MS = [1500, 2500, 3000, 4000];
const WATCH_WINDOW_SECONDS = 90;

/**
 * After the owner approves a draft they edited: wait for any lesson it taught and announce it once. Never throws;
 * a failed look is logged and the next one tries again.
 */
export async function watchForLessons(): Promise<void> {
  for (const delay of WATCH_DELAYS_MS) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      const { lessons } = await apiGet<{ lessons: Lesson[] }>(`/api/learned/recent?within=${WATCH_WINDOW_SECONDS}`, {
        noCache: true,
      });
      const fresh = lessons.filter((lesson) => lesson.id !== null && !announced.has(lesson.id));
      if (fresh.length > 0) {
        for (const lesson of fresh) if (lesson.id) announced.add(lesson.id);
        listeners[listeners.length - 1]?.(fresh);
        return;
      }
    } catch (cause) {
      console.warn("Looking for what an edit taught failed", cause);
    }
  }
}
