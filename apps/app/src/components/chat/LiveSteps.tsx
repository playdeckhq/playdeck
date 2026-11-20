"use client";

import { useEffect, useState } from "react";
import { Check, X } from "lucide-react";
import type { ToolCallState } from "./types";

type Step = { key: string; label: string; detail: string | null; state: "running" | "done" | "error" };

const DETAIL_MAX = 56;

function parsedArgs(call: ToolCallState): Record<string, unknown> | null {
  if (call.arguments) return call.arguments;
  try {
    const parsed: unknown = JSON.parse(call.argsText);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    // Arguments arrive in pieces; until the last piece lands they are not yet JSON, and the step shows no detail.
    return null;
  }
}

function texts(value: unknown): string[] {
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string" && v.trim() !== "");
  return [];
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function clip(text: string): string {
  return text.length > DETAIL_MAX ? `${text.slice(0, DETAIL_MAX - 1)}…` : text;
}

/** What the step is about, in a few words: the search, the sites, the person. */
function detailOf(call: ToolCallState): string | null {
  const args = parsedArgs(call);
  if (!args) return null;
  const urls = texts(args.urls ?? args.url);
  if (urls.length) return clip(urls.map(hostOf).join(", "));
  for (const key of ["queries", "query", "objective", "title", "topic", "name", "to"]) {
    const [first] = texts(args[key]);
    if (first) return clip(`“${first}”`);
  }
  return null;
}

function useSeconds(): number {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 250);
    return () => window.clearInterval(timer);
  }, []);
  return seconds;
}

/**
 * Live view of what the persona is doing while no answer text has arrived yet: one row per real step, from the
 * stream's tool-call events, with a running spinner that turns into a check or a cross.
 */
export default function LiveSteps({
  toolCalls,
  thinking,
  labelFor,
}: {
  toolCalls: ToolCallState[];
  thinking: boolean;
  labelFor: (toolName: string) => string;
}) {
  const seconds = useSeconds();
  const steps: Step[] = toolCalls.map((call) => ({
    key: call.id,
    label: labelFor(call.name),
    detail: detailOf(call),
    state: call.status,
  }));
  const anyRunning = steps.some((step) => step.state === "running");
  if (!anyRunning) {
    const label = steps.length ? "Writing the answer" : thinking ? "Thinking it through" : "Reading your message";
    steps.push({ key: "now", label, detail: null, state: "running" });
  }
  const lastRunning = steps.map((step) => step.state).lastIndexOf("running");

  return (
    <ol className="live-steps" role="status" aria-live="polite">
      {steps.map((step, index) => (
        <li key={step.key} className={`live-step is-${step.state}`}>
          <span className="live-step-mark" aria-hidden="true">
            {step.state === "running" ? (
              <span className="live-step-spin" />
            ) : step.state === "done" ? (
              <Check size={10} strokeWidth={3} />
            ) : (
              <X size={10} strokeWidth={3} />
            )}
          </span>
          <span className="live-step-label">{step.label}</span>
          {step.detail && <span className="live-step-detail">{step.detail}</span>}
          {index === lastRunning && seconds > 0 && <span className="live-step-time">{seconds}s</span>}
        </li>
      ))}
    </ol>
  );
}
