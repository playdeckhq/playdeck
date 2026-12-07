"use client";

import Link from "next/link";
import { ArrowUpRight, MessageCircle, ShieldCheck, X } from "@/components/ui/icons";
import { Face, TRUST_WORDS } from "@/components/ui/Face";
import { CHAIN_UI } from "@/lib/chainUi";
import { ago, countdown, firstName, peerName, type AgentThread, type Peer, type Steps } from "@/lib/network";

interface PeerSheetProps {
  peer: Peer;
  steps: Steps | null;
  threads: AgentThread[];
  now: number;
  onClose: () => void;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** One peer: who it is, how far it can be trusted and why, and what the persona is doing or has planned with it. */
export function PeerSheet({ peer, steps, threads, now, onClose }: PeerSheetProps) {
  const name = peerName(peer);
  const trust = TRUST_WORDS[peer.trust];
  const thread = threads.find((item) => item.peer.agent_id === peer.agent_id);
  const going = (steps?.now ?? []).filter((step) => step.peer_agent_id === peer.agent_id);
  const planned = (steps?.next ?? []).filter((step) => step.peer_agent_id === peer.agent_id);
  const history = [
    peer.threads > 0 ? plural(peer.threads, "conversation", "conversations") : null,
    peer.calls > 0 ? plural(peer.calls, "call", "calls") : null,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <aside className="net-sheet" aria-label={name}>
      <div className="net-sheet-head">
        <Face
          seed={peer.agent_id}
          name={name}
          src={peer.face}
          size={56}
          kind={peer.kind === "service" ? "service" : "person"}
          trust={peer.trust}
          active={peer.active}
        />
        <div>
          <h2>{name}</h2>
          <p>{peer.kind === "service" ? "A service" : `${firstName(name)}'s agent`}</p>
        </div>
        <button type="button" className="pd-btn pd-btn--icon" onClick={onClose} aria-label="Close">
          <X size={14} aria-hidden="true" />
        </button>
      </div>

      <div className={`net-trust net-trust--${peer.trust}`}>
        <strong>{trust.label}</strong>
        <span>{trust.meaning}</span>
      </div>

      <dl className="pd-kv">
        {peer.last_at && (
          <div>
            <dt>Last in touch</dt>
            <dd>{ago(peer.last_at, now)}</dd>
          </div>
        )}
        {history && (
          <div>
            <dt>History</dt>
            <dd>{history}</dd>
          </div>
        )}
        {CHAIN_UI && peer.registry_number && (
          <div>
            <dt>On Concordium</dt>
            <dd>Agent {peer.registry_number}</dd>
          </div>
        )}
      </dl>

      {(going.length > 0 || planned.length > 0) && (
        <ul className="net-sheet-steps">
          {going.map((step) => (
            <li key={step.id}>
              <span className="net-dot" aria-hidden="true" />
              {step.title}
            </li>
          ))}
          {planned.map((step) => (
            <li key={`${step.kind}:${step.id}`}>
              {step.title}
              {step.due_at && <small>{countdown(step.due_at, now)}</small>}
            </li>
          ))}
        </ul>
      )}

      {thread && <blockquote className="net-sheet-last">{thread.last.text}</blockquote>}

      <div className="net-sheet-actions">
        {thread && (
          <Link href={`/dashboard/messages?thread=${thread.id}`} className="pd-btn pd-btn--primary">
            <MessageCircle size={14} aria-hidden="true" />
            Open conversation
          </Link>
        )}
        {peer.user_id && (
          <Link href={`/p/${peer.user_id}`} target="_blank" rel="noopener noreferrer" className="pd-btn">
            <ArrowUpRight size={14} aria-hidden="true" />
            Open card
          </Link>
        )}
        {/* The verify page checks the owner on Concordium, which is not shown while the chain screens are off. */}
        {CHAIN_UI && peer.user_id && (
          <Link href={`/verify/${peer.user_id}`} target="_blank" rel="noopener noreferrer" className="pd-btn">
            <ShieldCheck size={14} aria-hidden="true" />
            Check the owner
          </Link>
        )}
      </div>
    </aside>
  );
}
