"use client";

import { ExternalLink, Power } from "@/components/ui/icons";

import { AgentFigure } from "@/components/ui/AgentFigure";
import { checkBadgeUrl, type BroughtAgent } from "@/lib/bring";

import { ShortKey } from "./ShortKey";

/** The first letters of an agent's first two words, for the round mark beside its name. */
function initialsOf(name: string): string {
  return name
    .trim()
    .split(/\s+/) // one or more spaces between words
    .slice(0, 2)
    .map((word) => word.charAt(0).toUpperCase())
    .join("");
}

interface Props {
  agents: BroughtAgent[];
  busy: string | null;
  onSwitchOff: (agent: BroughtAgent) => void;
}

/** The agents the user brought, each with its state as Concordium shows it now. Never lists the user's persona. */
export default function BroughtList({ agents, busy, onSwitchOff }: Props) {
  return (
    <section className="bring-list" aria-labelledby="bring-list-title">
      <h2 className="bring-title" id="bring-list-title">
        Agents you brought
      </h2>
      {agents.length === 0 ? (
        <div className="bring-none">
          <AgentFigure scene="bring" />
          <p>None yet. An agent you bring shows here with its state on Concordium.</p>
        </div>
      ) : (
        <ul className="bring-rows">
          {agents.map((agent) => (
            <li key={agent.token_id} className={`bring-row${agent.status === "Active" ? "" : " is-off"}`}>
              <span className="bring-row-face" aria-hidden="true">
                {initialsOf(agent.name)}
              </span>
              <span className="bring-row-name">
                <strong>{agent.name}</strong>
                <small>
                  Agent {agent.token_id}, key <ShortKey value={agent.address} />
                </small>
              </span>
              <span className="bring-row-acts">
                <span className={`bring-pill${agent.status === "Active" ? " is-on" : agent.status === "Revoked" ? " is-stopped" : ""}`} title={agent.status_problem ?? undefined}>
                  {agent.status === "Active" ? "Active" : agent.status === "Revoked" ? "Switched off" : "State unknown"}
                </span>
                <a className="identity-link" href={checkBadgeUrl(agent.badge)} target="_blank" rel="noreferrer">
                  Check <ExternalLink size={13} strokeWidth={1.75} />
                </a>
                {agent.status === "Active" && (
                  <button type="button" className="pd-btn bring-off" onClick={() => onSwitchOff(agent)} disabled={busy !== null}>
                    <Power size={13} aria-hidden="true" /> {busy === agent.token_id ? "Switching off…" : "Switch off"}
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
