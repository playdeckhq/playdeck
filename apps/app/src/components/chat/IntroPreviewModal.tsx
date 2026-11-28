"use client";

import { useEffect, useRef, useState } from "react";
import { Shield, X } from "lucide-react";
import { Avatar, Button } from "@/components/ui";
import type { PersonaHit } from "./types";

interface IntroPreviewModalProps {
  target: PersonaHit;
  /** The user's own persona name — used to sign the draft. */
  myName: string;
  onClose: () => void;
  /** Called after the message has been delivered. Receives the new thread id. */
  onSent: (threadId: string) => void;
  /** Posts the message; throws on failure. Returns the created thread id. */
  send: (message: string) => Promise<string>;
}

function firstName(name: string | undefined): string {
  if (!name) return "there";
  return name.trim().split(/\s+/)[0];
}

function buildDraft(target: PersonaHit, myName: string): string {
  const t = firstName(target.name);
  const me = myName || "my person";
  return [
    `Hi ${t}, ${me} came across your profile and wanted to connect.`,
    "",
    `Sent by ${me}'s replica.`,
  ].join("\n");
}

export default function IntroPreviewModal({
  target,
  myName,
  onClose,
  onSent,
  send,
}: IntroPreviewModalProps) {
  const [draft, setDraft] = useState(() => buildDraft(target, myName));
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Close on Escape so the modal feels modeless once you've read it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !sending) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, sending]);

  const handleSend = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    setError(null);
    try {
      const threadId = await send(text);
      onSent(threadId);
    } catch (e) {
      console.error("sending the intro failed", e);
      setError("That did not send. Try again.");
      setSending(false);
    }
  };

  const focusTextarea = () => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  };

  const headline =
    (target.description || "").split(". ")[0] || "On Playdeck";

  return (
    <div
      className="intro-modal-scrim"
      onClick={() => !sending && onClose()}
      role="dialog"
      aria-modal="true"
    >
      <div className="intro-modal" onClick={(e) => e.stopPropagation()}>
        <div className="intro-modal-header">
          <Avatar size="sm" src={target.avatar_url || undefined} name={target.name || "?"} variant="accent" />
          <div className="recipient-info">
            <div className="name">{target.name || "Someone"}</div>
            <div className="title body-s">{headline}</div>
          </div>
          <button
            type="button"
            className="close-btn"
            onClick={onClose}
            disabled={sending}
            aria-label="Close"
          >
            <X size={18} strokeWidth={1.5} />
          </button>
        </div>

        <div className="intro-modal-body">
          <p className="aria-intro body-s">
            This is what your replica would send to {firstName(target.name)}&apos;s replica. Change
            anything, or send it as it is.
          </p>
          {error && (
            <div className="banner banner-danger publish-error" role="alert">
              <span className="banner-msg">{error}</span>
            </div>
          )}
          <textarea
            ref={textareaRef}
            className="intro-draft"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            disabled={sending}
            rows={9}
            aria-label="The intro, as a draft"
          />
          <div className="trust-line">
            <Shield size={14} strokeWidth={1.5} />
            <span>
              This goes to {firstName(target.name)}&apos;s replica first. {firstName(target.name)} sees
              nothing from you until their replica says yes.
            </span>
          </div>
        </div>

        <div className="intro-modal-footer">
          <Button variant="tertiary" onClick={onClose} disabled={sending}>
            Cancel
          </Button>
          <div className="intro-modal-actions">
            <Button variant="secondary" onClick={focusTextarea} disabled={sending}>
              Edit more
            </Button>
            <Button onClick={handleSend} disabled={sending || !draft.trim()}>
              {sending ? "Sending…" : "Send it"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
