"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { CalendarSearch, FileText, MessageCircleQuestion, Sparkles, type LucideIcon } from "lucide-react";
import { useDashboard } from "@/contexts/DashboardContext";
import { authFetch } from "@/lib/api";
import { FIRST_TASK_KEY, patchOnboardingMeta } from "@/lib/onboarding";

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

interface Task {
  icon: LucideIcon;
  title: string;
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
    send: "Find three free one-hour slots in my calendar this week and list them, so I can offer them.",
    tone: "sky",
    needs: "calendar",
  },
  {
    icon: FileText,
    title: "Sum up a page I choose",
    send: "Read one of the Notion pages I shared with you and give me the five points that matter.",
    tone: "mint",
    needs: "notion",
  },
  {
    icon: MessageCircleQuestion,
    title: "Draft how you introduce me",
    send: "Draft the two lines you would use to introduce me to someone else's assistant. Ask me before using them.",
    tone: "sun",
  },
  {
    icon: Sparkles,
    title: "Tell me what you can do now",
    send: "With what I have connected right now, what can you do for me this week? Be specific and short.",
    tone: "coral",
  },
];

export default function TryStep() {
  const router = useRouter();
  const { refreshOnboarding } = useDashboard();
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

  const offered = TASKS.filter((t) => !t.needs || connected?.has(t.needs)).slice(0, 3);

  return (
    <section className="ob-stage">
      <div className="ob-words">
        <h1>
          <span className="ob-serif">Ready.</span>
          <span>Give it a first job.</span>
        </h1>
        <p className="ob-lede">Pick one. It answers in the chat, and anything that acts for you waits for your yes.</p>
      </div>

      <ul className="ob-tasks">
        {offered.map((task) => {
          const Icon = task.icon;
          return (
            <li key={task.title}>
              <button type="button" onClick={() => void finish(task)} disabled={connected === null || working !== null}>
                <span className={`ob-task-ico ob-task-ico--${task.tone}`}>
                  <Icon size={18} aria-hidden="true" />
                </span>
                <span>{working === task.title ? "Opening…" : task.title}</span>
              </button>
            </li>
          );
        })}
      </ul>

      <div className="ob-actions ob-actions--center">
        <button type="button" className="ob-link" onClick={() => void finish(null)} disabled={working !== null}>
          {working === "skip" ? "One sec…" : "Just open the app"}
        </button>
      </div>
    </section>
  );
}
