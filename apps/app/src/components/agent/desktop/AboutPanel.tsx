"use client";

import { X } from "@/components/ui/icons";

import { MODE_WORDS, levelWords, type AgentLevel, type ComputerStatus } from "@/lib/agent-console";

interface AboutProps {
  name: string;
  level: AgentLevel;
  status: ComputerStatus | null;
  /** How the computer is, in a word or two; null when it is not known (a recording asks nothing). */
  phase: string | null;
  /** Set when the desktop plays a recording: the day it was made. */
  recordedOn: string | null;
  onClose: () => void;
}

/** A small panel that says whose computer this is and how it is right now. */
export function AboutPanel({ name, level, status, phase, recordedOn, onClose }: AboutProps) {
  return (
    <section className="dk-about" role="dialog" aria-label={`About ${name}`}>
      <header className="dk-about-bar">
        <div className="dk-lights">
          <button type="button" className="dk-light dk-light--close" onClick={onClose} aria-label="Close">
            <X size={8} strokeWidth={3.2} aria-hidden />
          </button>
          <span className="dk-light is-idle" />
          <span className="dk-light is-idle" />
        </div>
      </header>
      <div className="dk-about-body">
        <span className="dk-about-face" aria-hidden="true">
          {name.slice(0, 1).toUpperCase()}
        </span>
        <h2>{name}</h2>
        <p className="dk-about-kind">An agent with a computer of its own</p>
        <dl>
          <dt>Owner</dt>
          <dd>{levelWords(level)}</dd>
          <dt>Computer</dt>
          <dd>Linux{phase ? `, ${phase.toLowerCase()}` : ""}</dd>
          {status && (
            <>
              <dt>Network</dt>
              <dd>{MODE_WORDS[status.mode].name}</dd>
            </>
          )}
          <dt>Kept</dt>
          <dd>Everything in /workspace, also while it sleeps</dd>
          <dt>Your keys</dt>
          <dd>None are on this computer</dd>
          {recordedOn && (
            <>
              <dt>Shown</dt>
              <dd>A recording from {recordedOn}</dd>
            </>
          )}
        </dl>
      </div>
    </section>
  );
}
