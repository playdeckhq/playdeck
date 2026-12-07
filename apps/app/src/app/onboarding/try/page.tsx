"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  CalendarSearch,
  Check,
  ChevronRight,
  Circle,
  FileText,
  MessageCircleQuestion,
  Sparkles,
  type IconComponent,
} from "@/components/ui/icons";
import { useDashboard } from "@/contexts/DashboardContext";
import { authFetch } from "@/lib/api";
import { FIRST_TASK_KEY, patchOnboardingMeta } from "@/lib/onboarding";
import { usePersonaFace } from "@/lib/persona-face";

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

const APP_NAMES: Record<NonNullable<Task["needs"]>, string> = { calendar: "Calendar", drive: "Drive", notion: "Notion" };

interface Task {
  icon: IconComponent;
  title: string;
  hint: string;
  /** What is sent to the assistant, in the owner's voice. */
  send: string;
  tone: string;
  /** The app the task needs, if any. A task whose app is not connected is not offered. */
  needs?: "calendar" | "drive" | "notion";
}

// Each first task ends in something the person can read and approve, so the first result is useful and the
// "asks first" rule is seen working, not just promised.
const TASKS: Task[] = [
  {
    icon: CalendarSearch,
    title: "Find three free hours this week",
    hint: "Reads your calendar and lists three free slots. Nothing is booked.",
    send: "Find three free one-hour slots in my calendar this week and list them, so I can offer them.",
    tone: "sky",
    needs: "calendar",
  },
  {
    icon: FileText,
    title: "Sum up a page I choose",
    hint: "Reads a Notion page you shared and gives you the five points that matter.",
    send: "Read one of the Notion pages I shared with you and give me the five points that matter.",
    tone: "mint",
    needs: "notion",
  },
  {
    icon: MessageCircleQuestion,
    title: "Draft how you introduce me",
    hint: "Two lines for other agents. It asks you before using them.",
    send: "Draft the two lines you would use to introduce me to someone else's agent. Ask me before using them.",
    tone: "sun",
  },
  {
    icon: Sparkles,
    title: "Tell me what you can do now",
    hint: "What it can do this week with what you have connected.",
    send: "With what I have connected right now, what can you do for me this week? Be specific and short.",
    tone: "coral",
  },
];

export default function TryStep() {
  const router = useRouter();
  const { user, refreshOnboarding } = useDashboard();
  const face = usePersonaFace(user?.id);
  const [connected, setConnected] = useState<Set<string> | null>(null);
  const [working, setWorking] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    authFetch(`${API_BASE}/api/connections/`)
      .then(async (res) => {
        const data = res.ok ? await res.json() : null;
        const c = data?.connections ?? {};
        const scopes = c.google?.connected === true ? String(c.google?.scopes ?? "") : "";
        const on = new Set<string>();
        if (scopes.includes("calendar")) on.add("calendar");
        if (scopes.includes("drive.file")) on.add("drive");
        if (c.notion?.connected) on.add("notion");
        if (c.github?.connected) on.add("github");
        if (c.linkedin?.connected) on.add("linkedin");
        if (c.telegram?.connected) on.add("telegram");
        if (!cancelled) setConnected(on);
      })
      .catch((err: unknown) => {
        console.warn("[onboarding] reading connections failed", err);
        if (!cancelled) setConnected(new Set());
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const finish = async (task: Task | null) => {
    setWorking(task?.title ?? "skip");
    // The chat picks the task up once it has loaded and sends it, so the first answer is already coming
    // when the person arrives.
    if (task) {
      try {
        window.sessionStorage.setItem(FIRST_TASK_KEY, task.send);
      } catch (err) {
        console.warn("[onboarding] could not hand the first task to the chat", err);
      }
    }
    await patchOnboardingMeta({ first_task_seen: true });
    await refreshOnboarding();
    router.replace("/dashboard/chat");
  };

  const offered = TASKS.filter((t) => !t.needs || connected?.has(t.needs));
  // The tasks that need an app not connected yet stay in view, so the person sees what connecting one adds.
  const waiting = connected === null ? [] : TASKS.filter((t) => t.needs && !connected.has(t.needs));

  const appCount = connected?.size ?? 0;

  return (
    <section className="ob-stage ob-stage--try">
      <div className="ob-words">
        <h1>Ready. Give it a first job.</h1>
        <p className="ob-lede">Pick one. It answers in the chat, and anything that acts for you waits for your yes.</p>
      </div>

      <div className="ob-split">
        <ul className="ob-card ob-tasks">
          {offered.map((task) => {
            const Icon = task.icon;
            return (
              <li key={task.title}>
                <button type="button" onClick={() => void finish(task)} disabled={connected === null || working !== null}>
                  <span className={`ob-task-ico ob-task-ico--${task.tone}`}>
                    <Icon size={18} aria-hidden="true" />
                  </span>
                  <span className="ob-task-words">
                    <b>{working === task.title ? "Opening…" : task.title}</b>
                    <small>{task.hint}</small>
                  </span>
                  <ChevronRight size={18} aria-hidden="true" className="ob-task-go" />
                </button>
              </li>
            );
          })}
          {waiting.map((task) => {
            const Icon = task.icon;
            return (
              <li key={task.title} className="is-waiting">
                <span className="ob-task-ico">
                  <Icon size={18} aria-hidden="true" />
                </span>
                <span className="ob-task-words">
                  <b>{task.title}</b>
                  <small>{task.hint}</small>
                </span>
                {task.needs && (
                  <Link className="ob-pill ob-pill--link" href="/onboarding/apps">
                    Connect {APP_NAMES[task.needs]}
                  </Link>
                )}
              </li>
            );
          })}
        </ul>

        <div className="ob-aside ob-ready">
          {face.src && <img className="ob-ready-face" src={face.src} alt="" width={64} height={64} />}
          <h2>Your Playdeck is ready.</h2>
          <ul>
            <li className="is-done">
              <Check size={15} aria-hidden="true" />
              <span>Your face and words are in</span>
            </li>
            <li className={appCount > 0 ? "is-done" : undefined}>
              {appCount > 0 ? <Check size={15} aria-hidden="true" /> : <Circle size={15} aria-hidden="true" />}
              <span>
                {connected === null
                  ? "Checking your apps…"
                  : appCount > 0
                    ? `${appCount} ${appCount === 1 ? "app" : "apps"} connected`
                    : "No apps yet, add them any time"}
              </span>
            </li>
            <li className="is-done">
              <Check size={15} aria-hidden="true" />
              <span>Your rules are set</span>
            </li>
          </ul>
          <div className="ob-aside-foot">
            <button type="button" className="ob-btn ob-btn--quiet" onClick={() => void finish(null)} disabled={working !== null}>
              {working === "skip" ? "One sec…" : "Just open the app"}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
