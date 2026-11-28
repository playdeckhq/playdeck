"use client";

import { Face, TRUST_WORDS } from "@/components/ui/Face";
import { firstName, peerName, type Peer } from "@/lib/network";

interface PeerStripProps {
  peers: Peer[];
  selected: string | null;
  onSelect: (agentId: string | null) => void;
}

/** The orbit's faces as one scrolling row, for screens too narrow to draw the orbit. Newest contact first. */
export function PeerStrip({ peers, selected, onSelect }: PeerStripProps) {
  return (
    <ul className="net-strip" aria-label="Who your replica deals with">
      {peers.map((peer) => {
        const name = peerName(peer);
        const isOn = peer.agent_id === selected;
        return (
          <li key={peer.agent_id}>
            <button
              type="button"
              className={`net-strip-peer${isOn ? " is-on" : ""}`}
              aria-pressed={isOn}
              aria-label={`${name}, ${TRUST_WORDS[peer.trust].label.toLowerCase()}`}
              onClick={() => onSelect(isOn ? null : peer.agent_id)}
            >
              <Face
                seed={peer.agent_id}
                name={name}
                src={peer.face}
                size={44}
                kind={peer.kind === "service" ? "service" : "person"}
                trust={peer.trust}
                active={peer.active}
              />
              <span>{firstName(name)}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
