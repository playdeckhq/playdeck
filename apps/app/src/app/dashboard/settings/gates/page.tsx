"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Check, Copy, DoorClosed } from "@/components/ui/icons";

import { useDashboard } from "@/contexts/DashboardContext";
import { ApiError } from "@/lib/api";
import { CHAIN_UI } from "@/lib/chainUi";
import { messageOf } from "@/lib/concordium";
import {
  ACCESS_WORDS,
  DEFAULT_PER_MINUTE,
  GATE_KINDS,
  KIND_WORDS,
  MAX_GATE_NAME,
  MAX_PER_MINUTE,
  NO_MICRO,
  REFUSAL_WORDS,
  ccdOf,
  deleteGate,
  getGateDecisions,
  getGates,
  makeGate,
  microCcdOf,
  switchGate,
  type Gate,
  type GateAccess,
  type GateDecision,
  type GateKind,
  type MadeGate,
} from "@/lib/gates";
import { WaitLine } from "@/components/ui/DotGrid";

const COPIED_MS = 1800;

const TARGET_HINTS: Record<GateKind, string> = {
  a2a: "Its card or site address. The gate serves the card with its own address in it.",
  mcp: "The address of the MCP server over streamable HTTP.",
  web: "Any https address that takes web or JSON requests.",
};

function decisionWords(decision: GateDecision): string {
  if (decision.allowed) return decision.level === "public" ? "Let in, unverified" : "Let in, verified owner";
  return `Turned away: ${REFUSAL_WORDS[decision.error ?? ""] ?? decision.error ?? "unknown"}`;
}

function Decisions({ gate }: { gate: Gate }) {
  const [shown, setShown] = useState<{ decisions: GateDecision[]; available: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [turn, setTurn] = useState(0);

  useEffect(() => {
    let cancelled = false;
    getGateDecisions(gate.id)
      .then((loaded) => {
        if (cancelled) return;
        setShown(loaded);
        setError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        console.error("Loading gate decisions failed", cause);
        setError(messageOf(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [gate.id, turn]);

  if (error) {
    return (
      <div className="sm-error" role="alert">
        <span>The last decisions did not load. {error}</span>
        <button type="button" className="pd-btn" onClick={() => setTurn((t) => t + 1)}>
          Try again
        </button>
      </div>
    );
  }
  if (shown === null) return <WaitLine className="agt-quiet" label="Loading" />;
  if (!shown.available) return <p className="agt-quiet">The gate&apos;s record cannot be read from this server.</p>;
  if (shown.decisions.length === 0) return <p className="agt-quiet">No calls yet.</p>;
  return (
    <ul className="gtu-decisions">
      {shown.decisions.map((decision) => (
        <li key={decision.hash} className={decision.allowed ? "gtu-allowed" : "gtu-refused"}>
          <span>{decisionWords(decision)}</span>
          <small>
            {new Date(decision.at).toLocaleString()} · {decision.method} {decision.path}
            {decision.badge ? ` · badge ${decision.badge}` : ""}
          </small>
        </li>
      ))}
    </ul>
  );
}

/** /dashboard/settings/gates: a gate URL in front of any agent, checked against Concordium. */
export default function GatesPage() {
  const { user } = useDashboard();
  const userId = user?.id;

  const [gates, setGates] = useState<Gate[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isNotSetUp, setIsNotSetUp] = useState(false);
  const [turn, setTurn] = useState(0);

  const [name, setName] = useState("");
  const [kind, setKind] = useState<GateKind>("a2a");
  const [target, setTarget] = useState("");
  const [access, setAccess] = useState<GateAccess>("verified");
  const [perMinute, setPerMinute] = useState(String(DEFAULT_PER_MINUTE));
  const [price, setPrice] = useState("");
  const [making, setMaking] = useState(false);
  const [makeError, setMakeError] = useState<string | null>(null);
  const [made, setMade] = useState<MadeGate | null>(null);

  const [busy, setBusy] = useState<string | null>(null);
  const [rowError, setRowError] = useState<string | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);

  useEffect(() => {
    if (!userId || !CHAIN_UI) return;
    let cancelled = false;
    getGates()
      .then((loaded) => {
        if (cancelled) return;
        setGates(loaded.gates);
        setLoadError(null);
        setIsNotSetUp(false);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        // 503: the server has no table for gates yet. A state of the page, not a failure.
        if (cause instanceof ApiError && cause.status === 503) {
          setIsNotSetUp(true);
          return;
        }
        console.error("Loading gates failed", cause);
        setLoadError(messageOf(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [userId, turn]);

  const priceMicro = price.trim() === "" ? null : microCcdOf(price);
  const priceIsBad = price.trim() !== "" && (priceMicro === null || priceMicro === NO_MICRO);
  const perMinuteValue = Number.parseInt(perMinute, 10);
  const perMinuteIsBad = access === "public" && !(perMinuteValue >= 1 && perMinuteValue <= MAX_PER_MINUTE);

  async function make(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (making || !name.trim() || !target.trim() || priceIsBad || perMinuteIsBad) return;
    setMaking(true);
    setMakeError(null);
    setMade(null);
    try {
      const result = await makeGate({
        name: name.trim(),
        kind,
        target_url: target.trim(),
        access,
        ...(access === "public" ? { public_per_minute: perMinuteValue } : {}),
        ...(priceMicro === null ? {} : { price_micro_ccd: priceMicro.toString() }),
      });
      setMade(result);
      setName("");
      setTarget("");
      setPrice("");
      setGates((current) => (current ? [result.gate, ...current] : current));
    } catch (cause) {
      console.error("Making a gate failed", cause);
      setMakeError(`No gate was made. ${messageOf(cause)}`);
    } finally {
      setMaking(false);
    }
  }

  async function toggle(gate: Gate) {
    if (busy) return;
    setBusy(gate.id);
    setRowError(null);
    try {
      const switched = await switchGate(gate.id, !gate.enabled);
      setGates((current) => current?.map((g) => (g.id === switched.id ? switched : g)) ?? current);
    } catch (cause) {
      console.error("Switching a gate failed", cause);
      setRowError(`The gate was not switched. ${messageOf(cause)}`);
    } finally {
      setBusy(null);
    }
  }

  async function remove(gate: Gate) {
    if (busy) return;
    if (!window.confirm(`Delete the gate in front of ${gate.name}? Its address stops working at once.`)) return;
    setBusy(gate.id);
    setRowError(null);
    try {
      await deleteGate(gate.id);
      setGates((current) => current?.filter((g) => g.id !== gate.id) ?? current);
    } catch (cause) {
      console.error("Deleting a gate failed", cause);
      setRowError(`The gate was not deleted. ${messageOf(cause)}`);
    } finally {
      setBusy(null);
    }
  }

  async function copy(key: string, value: string) {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(value);
    } catch (cause) {
      console.error("Copying failed", cause);
      setCopyError("That did not copy. Select the text and copy it by hand.");
      return;
    }
    setCopied(key);
    window.setTimeout(() => setCopied((current) => (current === key ? null : current)), COPIED_MS);
  }

  function copyButton(id: string, value: string, label: string) {
    return (
      <button type="button" className="pd-btn" onClick={() => void copy(id, value)}>
        {copied === id ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
        {copied === id ? "Copied" : label}
      </button>
    );
  }

  if (!CHAIN_UI) {
    return (
      <div className="settings-main sm-page agt-page gtu-page">
        <div className="settings-header">
          <h1 className="display-s">Gates</h1>
          <p className="body secondary">This part of Playdeck is switched off for now.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="settings-main sm-page agt-page gtu-page">
      <div className="settings-header">
        <h1 className="display-s">Gates</h1>
        <p className="body secondary">
          Put a gate in front of any agent. Set to agents with a verified owner, it lets in only callers whose owner is
          verified on Concordium. Set to anyone, it lets in every caller, up to the limit you set for each.
        </p>
      </div>

      <div className="sm-seal">
        <span className="sm-seal-ico" aria-hidden="true">
          <DoorClosed size={16} />
        </span>
        <div>
          <b>What is checked where</b>
          <small>
            A caller&apos;s badge, its key and whether its owner switched it off are read from Concordium. That a
            request came through the gate is Playdeck&apos;s word: the gate adds a secret your agent checks. Every
            decision is written to the gate&apos;s record, which is anchored on Concordium.
          </small>
        </div>
      </div>

      <div className="agt-body">
        <section className="you-sec">
          <div>
            <h2 className="you-h">
              Your gates <span className="you-count">{gates?.length ?? 0}</span>
            </h2>
            <p className="you-sub">Give callers the gate&apos;s address instead of your agent&apos;s own.</p>
          </div>
          {isNotSetUp ? (
            <p className="agt-quiet">Gates are not set up on this server yet.</p>
          ) : loadError ? (
            <div className="sm-error" role="alert">
              <span>Your gates did not load. {loadError}</span>
              <button type="button" className="pd-btn" onClick={() => setTurn((t) => t + 1)}>
                Try again
              </button>
            </div>
          ) : gates === null ? (
            <WaitLine className="agt-quiet" label="Loading" />
          ) : gates.length === 0 ? (
            <p className="agt-quiet">No gates yet. Make one below.</p>
          ) : (
            <ul className="agt-list">
              {gates.map((gate) => (
                <li key={gate.id} className="gtu-gate">
                  <div className="agt-row">
                    <span className="agt-row-text">
                      <b>
                        {gate.name} {!gate.enabled && <span className="gtu-tag">Off</span>}
                      </b>
                      <small>
                        {KIND_WORDS[gate.kind]} · {ACCESS_WORDS[gate.access]}
                        {gate.access === "public" ? `, ${gate.public_per_minute} a minute` : ""} · secret ending{" "}
                        {gate.secret_hint}
                        {gate.price ? ` · ${ccdOf(gate.price.micro_ccd)} a call` : ""}
                        {gate.price && !gate.price.charged && <span className="gtu-tag">In build</span>}
                      </small>
                      <small className="gtu-target">To {gate.target_url}</small>
                    </span>
                    <button type="button" className="pd-btn" onClick={() => void toggle(gate)} disabled={busy !== null}>
                      {busy === gate.id ? "Saving…" : gate.enabled ? "Switch off" : "Switch on"}
                    </button>
                    <button type="button" className="pd-btn" onClick={() => void remove(gate)} disabled={busy !== null}>
                      Delete
                    </button>
                  </div>
                  <div className="agt-secret">
                    <code>{gate.url}</code>
                    {copyButton(`url-${gate.id}`, gate.url, "Copy address")}
                  </div>
                  <button
                    type="button"
                    className="gtu-more"
                    aria-expanded={opened === gate.id}
                    onClick={() => setOpened((current) => (current === gate.id ? null : gate.id))}
                  >
                    {opened === gate.id ? "Hide the last decisions" : "See the last decisions"}
                  </button>
                  {opened === gate.id && <Decisions gate={gate} />}
                </li>
              ))}
            </ul>
          )}
          {rowError && (
            <p className="sm-error" role="alert">
              {rowError}
            </p>
          )}
        </section>

        {!isNotSetUp && (
          <section className="you-sec">
            <div>
              <h2 className="you-h">Make a gate</h2>
              <p className="you-sub">
                Your agent stays where it is. Set it to answer only requests that carry the gate&apos;s secret.
              </p>
            </div>
            <form className="agt-form" onSubmit={(event) => void make(event)}>
              <label className="you-field">
                <span className="you-label">Name</span>
                <input
                  className="agt-input"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="My research agent"
                  maxLength={MAX_GATE_NAME}
                  disabled={making}
                  required
                />
              </label>
              <fieldset className="agt-perms" disabled={making}>
                <legend className="you-label">What is behind it</legend>
                {GATE_KINDS.map((option) => (
                  <label key={option} className="agt-check">
                    <input type="radio" name="gate-kind" checked={kind === option} onChange={() => setKind(option)} />
                    {KIND_WORDS[option]}
                  </label>
                ))}
              </fieldset>
              <label className="you-field">
                <span className="you-label">Its address</span>
                <input
                  className="agt-input"
                  value={target}
                  onChange={(event) => setTarget(event.target.value)}
                  placeholder="https://agent.example.com"
                  inputMode="url"
                  disabled={making}
                  required
                />
                <small className="agt-quiet">{TARGET_HINTS[kind]}</small>
              </label>
              <fieldset className="agt-perms" disabled={making}>
                <legend className="you-label">Who may pass</legend>
                {(["verified", "public"] as const).map((option) => (
                  <label key={option} className="agt-check">
                    <input type="radio" name="gate-access" checked={access === option} onChange={() => setAccess(option)} />
                    {ACCESS_WORDS[option]}
                  </label>
                ))}
              </fieldset>
              {access === "public" && (
                <label className="you-field">
                  <span className="you-label">Calls a minute for each caller</span>
                  <input
                    className="agt-input gtu-short"
                    type="number"
                    min={1}
                    max={MAX_PER_MINUTE}
                    value={perMinute}
                    onChange={(event) => setPerMinute(event.target.value)}
                    disabled={making}
                    aria-invalid={perMinuteIsBad}
                  />
                </label>
              )}
              <label className="you-field">
                <span className="you-label">
                  Price a call in CCD (optional) <span className="gtu-tag">In build</span>
                </span>
                <input
                  className="agt-input gtu-short"
                  value={price}
                  onChange={(event) => setPrice(event.target.value)}
                  placeholder="0.5"
                  inputMode="decimal"
                  disabled={making}
                  aria-invalid={priceIsBad}
                />
                <small className="agt-quiet">Kept and shown on the gate. Nobody is charged yet.</small>
              </label>
              <div className="agt-actions">
                <button
                  type="submit"
                  className="pd-btn pd-btn--primary"
                  disabled={making || !name.trim() || !target.trim() || priceIsBad || perMinuteIsBad}
                >
                  {making ? "Making…" : "Make a gate"}
                </button>
              </div>
              {makeError && (
                <p className="sm-error" role="alert">
                  {makeError}
                </p>
              )}
            </form>

            {made && (
              <div className="agt-issued" role="status">
                <b>Gate for {made.gate.name}</b>
                <small>Give callers this address.</small>
                <div className="agt-secret">
                  <code>{made.gate.url}</code>
                  {copyButton("made-url", made.gate.url, "Copy address")}
                </div>
                <small>
                  Set your agent to refuse any request without this secret in the {made.secret_header} header. Copy it
                  now. It will not be shown again.
                </small>
                <div className="agt-secret">
                  <code>{made.secret}</code>
                  {copyButton("made-secret", made.secret, "Copy secret")}
                </div>
                {copyError && (
                  <p className="sm-error" role="alert">
                    {copyError}
                  </p>
                )}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
