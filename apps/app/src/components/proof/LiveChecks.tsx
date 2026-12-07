"use client";

import { useState } from "react";
import { CircleCheck, CircleMinus, CircleX, ExternalLink, Globe, Server } from "@/components/ui/icons";
import {
  DEMO_AGENT,
  OUTSIDE_AGENTS,
  REVOKED_AGENT,
  chainName,
  checkAgent,
  checkThroughPlaydeck,
  type AgentProof,
  type ProofLine,
  type Status,
} from "@/lib/proof";

interface Run {
  demo: AgentProof;
  playdeck: ProofLine[];
  revoked: AgentProof;
  outside: AgentProof[];
  at: Date;
}

const STATUS_LABEL: Record<Status, string> = { pass: "Passed", fail: "Refused", unavailable: "Not available" };

export function LiveChecks() {
  const [run, setRun] = useState<Run | null>(null);
  const [checking, setChecking] = useState(false);

  async function checkNow() {
    setChecking(true);
    try {
      // None of these throws: each failure comes back as a "not available" line that says why.
      const [demo, playdeck, revoked, ...outside] = await Promise.all([
        checkAgent(DEMO_AGENT),
        checkThroughPlaydeck(),
        checkAgent(REVOKED_AGENT),
        ...OUTSIDE_AGENTS.map((agentId) => checkAgent(agentId)),
      ]);
      setRun({ demo, playdeck, revoked, outside, at: new Date() });
    } finally {
      setChecking(false);
    }
  }

  const demoLines = run ? [...run.demo.lines, ...run.playdeck] : null;
  const direct = demoLines?.filter((line) => line.route === "direct").length ?? 0;

  return (
    <>
      <section className="prf-section" id="check" aria-labelledby="prf-check-title">
        <h2 className="prf-h2" id="prf-check-title">Check it now</h2>
        <p className="prf-lede">
          For the demo agent (agent {DEMO_AGENT}): the registry entry, Concordium&apos;s badge check, the key binding, the
          newest receipt anchor and the vault proof. No wallet, no key.
        </p>
        <button type="button" className="card-btn card-btn--main prf-run" onClick={checkNow} disabled={checking}>
          {checking ? "Checking" : run ? "Check again" : "Check it now"}
        </button>
        {run && demoLines && (
          <p className="prf-summary">
            {direct} of {demoLines.length} checks went straight from your browser to Concordium; {demoLines.length - direct} came
            through Playdeck. Checked at {run.at.toLocaleTimeString()}.
          </p>
        )}
        <Lines lines={demoLines} busy={checking} placeholder={["Agent Registry entry", "Concordium's badge check", "Key binding", "Newest receipt anchor", "Vault proof"]} />
      </section>

      <section className="prf-section" aria-labelledby="prf-pair-title">
        <h2 className="prf-h2" id="prf-pair-title">A pass and a refusal</h2>
        <p className="prf-lede">
          The same owner, the same checks. Agent {DEMO_AGENT} is active. Agent {REVOKED_AGENT} was switched off on chain by its
          owner, and every check refuses it.
        </p>
        <div className="prf-pair">
          <AgentColumn title={`Agent ${DEMO_AGENT}`} proof={run?.demo ?? null} busy={checking} />
          <AgentColumn title={`Agent ${REVOKED_AGENT}`} proof={run?.revoked ?? null} busy={checking} />
        </div>
      </section>

      <section className="prf-section" aria-labelledby="prf-outside-title">
        <h2 className="prf-h2" id="prf-outside-title">Agents from other chains</h2>
        <p className="prf-lede">
          Each keeps its own key where it lives. One command bound that key to its owner in Concordium&apos;s Key Registry.
        </p>
        <div className="prf-pair">
          {OUTSIDE_AGENTS.map((agentId, index) => {
            const proof = run?.outside[index] ?? null;
            return (
              <AgentColumn
                key={agentId}
                title={`Agent ${agentId}`}
                proof={proof}
                busy={checking}
                note={proof?.keyNamespace ? `Key on ${chainName(proof.keyNamespace)}. This agent did not move chains.` : null}
              />
            );
          })}
        </div>
      </section>
    </>
  );
}

function AgentColumn({ title, proof, busy, note = null }: { title: string; proof: AgentProof | null; busy: boolean; note?: string | null }) {
  return (
    <div className="prf-col">
      <h3 className="prf-h3">
        {title}
        {proof?.status && <span className="prf-col-state">{proof.status}</span>}
      </h3>
      {note && <p className="prf-col-note">{note}</p>}
      <Lines lines={proof?.lines ?? null} busy={busy} placeholder={["Agent Registry entry", "Concordium's badge check", "Key binding"]} compact />
    </div>
  );
}

function Lines({ lines, busy, placeholder, compact = false }: { lines: ProofLine[] | null; busy: boolean; placeholder: string[]; compact?: boolean }) {
  return (
    <ul className={`prf-lines${compact ? " prf-lines--compact" : ""}`} aria-live="polite" aria-busy={busy}>
      {lines
        ? lines.map((line) => <Line key={line.id} line={line} />)
        : placeholder.map((label) => (
            <li key={label} className="prf-line">
              <div className="prf-line-head">
                <span className="prf-line-name">{label}</span>
                <span className="prf-pill prf-pill--idle">{busy ? "Checking" : "Not checked yet"}</span>
              </div>
            </li>
          ))}
    </ul>
  );
}

function Line({ line }: { line: ProofLine }) {
  return (
    <li className="prf-line">
      <div className="prf-line-head">
        <span className="prf-line-name">{line.label}</span>
        <span className={`prf-pill prf-pill--${line.status}`}>
          {line.status === "pass" ? (
            <CircleCheck size={14} strokeWidth={2} aria-hidden />
          ) : line.status === "fail" ? (
            <CircleX size={14} strokeWidth={2} aria-hidden />
          ) : (
            <CircleMinus size={14} strokeWidth={2} aria-hidden />
          )}
          {STATUS_LABEL[line.status]}
        </span>
      </div>
      <p className="prf-evidence">{line.evidence}</p>
      <div className="prf-line-foot">
        <span className={`prf-route prf-route--${line.route}`}>
          {line.route === "direct" ? <Globe size={13} strokeWidth={2} aria-hidden /> : <Server size={13} strokeWidth={2} aria-hidden />}
          {line.route === "direct" ? "Direct from your browser" : "Through Playdeck"}
          <span className="prf-source">: {line.source}</span>
        </span>
        {line.link && (
          <a className="prf-link" href={line.link.url} target="_blank" rel="noreferrer">
            {line.link.label}
            <ExternalLink size={13} strokeWidth={2} aria-hidden />
          </a>
        )}
      </div>
    </li>
  );
}
