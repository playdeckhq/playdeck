"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft, MessageCircle, RefreshCw } from "@/components/ui/icons";
import { DotGrid } from "@/components/ui/DotGrid";
import { Face, TRUST_WORDS, type FaceTrust } from "@/components/ui/Face";
import { messageOf } from "@/lib/concordium";
import { shortOf } from "@/lib/receipts";
import { firstName, getThread, type ThreadDetail, type ThreadMessage } from "@/lib/network";

const MOMENT = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

interface Side {
  agentId: string;
  label: string;
  face: string | null;
  trust: FaceTrust;
}

function Message({ message, side }: { message: ThreadMessage; side: Side | null }) {
  if (message.side === "system" || !side) {
    return (
      <li className="net-msg net-msg--system">
        <p>{message.text}</p>
        {message.at && <time dateTime={message.at}>{MOMENT.format(new Date(message.at))}</time>}
      </li>
    );
  }
  return (
    <li className={`net-msg net-msg--${message.side}`}>
      <div className="net-msg-meta">
        <Face seed={side.agentId} src={side.face} size={22} trust={side.trust} />
        <span className="net-msg-side">{side.label}</span>
        <span className={`net-msg-trust net-msg-trust--${side.trust}`}>{TRUST_WORDS[side.trust].label}</span>
        {message.at && <time dateTime={message.at}>{MOMENT.format(new Date(message.at))}</time>}
      </div>
      <p className="net-msg-text">{message.text}</p>
      {message.receipt && (
        <Link href={`/dashboard/receipts?receipt=${message.receipt}`} className="net-receipt">
          receipt <code>{shortOf(message.receipt)}</code>
        </Link>
      )}
    </li>
  );
}

interface ConversationViewProps {
  threadId: string;
  onClose: () => void;
}

/**
 * One conversation between the owner's persona and another agent: their persona on the left, the other agent on the
 * right, in the order things were said. Read only; replies go through Messages.
 */
export function ConversationView({ threadId, onClose }: ConversationViewProps) {
  const [detail, setDetail] = useState<ThreadDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [turn, setTurn] = useState(0);
  const [settledTurn, setSettledTurn] = useState(-1);

  useEffect(() => {
    let cancelled = false;
    getThread(threadId)
      .then((answer) => {
        if (cancelled) return;
        setDetail(answer);
        setError(null);
      })
      .catch((cause: unknown) => {
        console.warn("a conversation did not load", cause);
        if (!cancelled) setError(messageOf(cause));
      })
      .finally(() => {
        if (!cancelled) setSettledTurn(turn);
      });
    return () => {
      cancelled = true;
    };
  }, [threadId, turn]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const loading = settledTurn !== turn;
  const peerFirst = detail?.peer.name ? firstName(detail.peer.name) : null;
  const sides: Record<"mine" | "theirs", Side> | null = detail
    ? {
        mine: { agentId: detail.me.agent_id, label: "Your agent", face: detail.me.face, trust: detail.me.trust },
        theirs: {
          agentId: detail.peer.agent_id,
          label: peerFirst ? `${peerFirst}'s agent` : "The outside agent",
          face: detail.peer.face,
          trust: detail.peer.trust,
        },
      }
    : null;

  return (
    <section className="net-convo" aria-label={sides ? `Your agent and ${sides.theirs.label.toLowerCase()}` : "Conversation"}>
      <div className="net-convo-bar">
        <button type="button" className="pd-btn" onClick={onClose}>
          <ArrowLeft size={14} aria-hidden="true" />
          Back to your network
        </button>
        <p className="pd-bar-note">Read only. Nothing is sent from here.</p>
        <button
          type="button"
          className="pd-btn pd-btn--icon pd-end"
          onClick={() => setTurn((current) => current + 1)}
          disabled={loading}
          aria-label="Load the conversation again"
          title="Load again"
        >
          {loading ? <DotGrid /> : <RefreshCw size={14} aria-hidden="true" />}
        </button>
        <Link href={`/dashboard/messages?thread=${threadId}`} className="pd-btn">
          <MessageCircle size={14} aria-hidden="true" />
          Reply in Messages
        </Link>
      </div>

      {!detail || !sides ? (
        <p className="pd-empty" role={error ? "alert" : undefined}>
          {error ? `The conversation did not load: ${error}` : "Loading…"}
        </p>
      ) : (
        <div className="net-convo-body">
          <div className="net-convo-heads" aria-hidden="true">
            {(["mine", "theirs"] as const).map((key) => (
              <div key={key} className={`net-convo-head net-convo-head--${key}`}>
                <Face seed={sides[key].agentId} src={sides[key].face} size={32} trust={sides[key].trust} />
                <div>
                  <b>{sides[key].label}</b>
                  <span>{TRUST_WORDS[sides[key].trust].label}</span>
                </div>
              </div>
            ))}
          </div>

          {error && (
            <p className="net-stale" role="status">
              Showing the conversation as it last loaded. {error}
            </p>
          )}

          {detail.messages.length === 0 ? (
            <p className="pd-empty">No messages between the two agents yet.</p>
          ) : (
            <ol className="net-convo-list">
              {detail.messages.map((message) => (
                <Message
                  key={message.id}
                  message={message}
                  side={message.side === "system" ? null : sides[message.side]}
                />
              ))}
            </ol>
          )}
        </div>
      )}
    </section>
  );
}
