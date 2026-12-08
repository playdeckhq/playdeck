"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowUp } from "@/components/ui/icons";
import ChatMarkdown from "@/components/chat/ChatMarkdown";

import { spokenSoFar, type ChatLine } from "@/lib/agent-desktop";

interface ChatProps {
  name: string;
  thread: ChatLine[];
  /** What the agent has said so far in the turn that is still running. */
  saying: string;
  busy: boolean;
  /** A turn started elsewhere (a scheduled task, a mail) is running. The owner can still send. */
  isFeedRunning: boolean;
  /** What the agent is doing right now, in a few words, while a turn runs. */
  working: string;
  error: string | null;
  /** Null while the desktop plays a recording: nothing can be sent. */
  onSend: ((message: string) => void) | null;
}

/**
 * The owner's conversation with the agent in this visit, and the place to ask it for the next job. Turns started
 * elsewhere show here too: a quiet line for what started them, then the agent's reply.
 */
export function ChatApp({ name, thread, saying, busy, isFeedRunning, working, error, onSend }: ChatProps) {
  const [typed, setTyped] = useState("");
  const end = useRef<HTMLDivElement>(null);

  // The newest line is at the bottom, so the view follows it as the agent speaks.
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [thread.length, saying, busy, isFeedRunning]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const message = typed.trim();
    if (message === "" || busy || onSend === null) return;
    onSend(message);
    setTyped("");
  };

  const isEmpty = thread.length === 0 && !busy && !isFeedRunning && error === null;
  const spoken = spokenSoFar(saying);

  return (
    <div className="dk-chat">
      <div className="dk-chat-lines">
        {isEmpty && (
          <p className="dk-chat-empty">
            {onSend === null
              ? `Press Play to watch one job ${name} did.`
              : `Ask ${name} for a job. Its apps open on this desktop as it works.`}
          </p>
        )}
        {thread.map((line, index) =>
          line.from === "note" ? (
            <p key={index} className="dk-chat-note" dir="auto">
              {line.text}
            </p>
          ) : (
            <div key={index} className={line.from === "you" ? "dk-bubble dk-bubble--you" : "dk-bubble"}>
              {line.from === "you" ? line.text : <ChatMarkdown>{line.text}</ChatMarkdown>}
            </div>
          ),
        )}
        {busy && spoken !== "" && (
          <div className="dk-bubble">
            <ChatMarkdown>{spoken}</ChatMarkdown>
          </div>
        )}
        {(busy || isFeedRunning) && (
          <p className="dk-chat-working">
            <span className="dk-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            {working}
          </p>
        )}
        {error !== null && <p className="dk-chat-error">{error}</p>}
        <div ref={end} />
      </div>
      {onSend === null ? (
        <p className="dk-chat-closed">A recording. Nothing can be sent from here.</p>
      ) : (
        <form className="dk-chat-form" onSubmit={submit}>
          <input value={typed} onChange={(event) => setTyped(event.target.value)} placeholder={`Message ${name}`} aria-label={`Message ${name}`} disabled={busy} />
          <button type="submit" disabled={busy || typed.trim() === ""} aria-label="Send">
            <ArrowUp size={15} strokeWidth={2.6} />
          </button>
        </form>
      )}
    </div>
  );
}
