"use client";

import { useMemo } from "react";
import { Face, TRUST_WORDS } from "@/components/ui/Face";
import { peerName, type Me, type Peer } from "@/lib/network";
import { CENTRE_FACE, layOut, ORBIT_SIZE, RINGS } from "./orbit-layout";

interface OrbitProps {
  me: Me;
  peers: Peer[];
  selected: string | null;
  onSelect: (agentId: string | null) => void;
}

/** The owner's persona in the middle and everyone it deals with around it, nearer the middle the more recent. */
export function Orbit({ me, peers, selected, onSelect }: OrbitProps) {
  const { placed, hidden } = useMemo(() => layOut(peers), [peers]);
  const half = ORBIT_SIZE / 2;

  return (
    <div className="net-orbit">
      <svg className="net-orbit-rings" viewBox={`0 0 ${ORBIT_SIZE} ${ORBIT_SIZE}`} aria-hidden="true">
        {RINGS.map(({ ring, radius, label }) => (
          <g key={ring}>
            <circle cx={half} cy={half} r={radius} />
            {/* The ring's name sits on the ring itself, at the top, on a patch of page colour. */}
            <text x={half} y={half - radius} dy="0.35em">
              {label}
            </text>
          </g>
        ))}
      </svg>

      <span className="net-orbit-me" style={{ width: CENTRE_FACE, height: CENTRE_FACE }}>
        <Face seed={me.agent_id} name={me.name ? `${me.name} (your replica)` : "Your replica"} src={me.face} size={CENTRE_FACE} />
      </span>

      <ul className="net-orbit-peers">
        {placed.map(({ peer, x, y, face }) => {
          const name = peerName(peer);
          const isOn = peer.agent_id === selected;
          return (
            <li key={peer.agent_id} style={{ left: `${x * 100}%`, top: `${y * 100}%` }}>
              <button
                type="button"
                className={`net-orbit-peer${isOn ? " is-on" : ""}`}
                aria-pressed={isOn}
                aria-label={`${name}, ${TRUST_WORDS[peer.trust].label.toLowerCase()}${peer.active ? ", talking now" : ""}`}
                onClick={() => onSelect(isOn ? null : peer.agent_id)}
              >
                <Face
                  seed={peer.agent_id}
                  name={name}
                  src={peer.face}
                  size={face}
                  kind={peer.kind === "service" ? "service" : "person"}
                  trust={peer.trust}
                  active={peer.active}
                />
                <span className="net-orbit-name">{name}</span>
              </button>
            </li>
          );
        })}
      </ul>

      {hidden > 0 && (
        <p className="net-orbit-more">
          {hidden} more not shown
        </p>
      )}
    </div>
  );
}
