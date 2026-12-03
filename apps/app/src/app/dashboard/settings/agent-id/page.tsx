"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Check, Copy, ExternalLink, Fingerprint } from "lucide-react";

import { WaitLine } from "@/components/ui/DotGrid";
import { useDashboard } from "@/contexts/DashboardContext";
import {
  contractUrl,
  getAgentIdStatus,
  laneWords,
  makeBindCall,
  type AgentIdStatus,
  type BindCall,
} from "@/lib/agent-id-bind";
import { CHAIN_UI } from "@/lib/chainUi";
import { messageOf } from "@/lib/concordium";

const COPIED_MS = 1800;

/**
 * /dashboard/settings/agent-id. An Agent ID holder vouches for the agent's own key with one call that the holder's
 * own agent sends from the holder's own wallet. This page only shows that call: it never connects to a wallet, shows
 * no QR code and asks for no pairing code.
 */
export default function AgentIdSettingsPage() {
  if (!CHAIN_UI) {
    return (
      <div className="settings-main sm-page agt-page">
        <div className="settings-header">
          <h1 className="display-s">Agent ID</h1>
          <p className="body secondary">This part of Playdeck is switched off for now.</p>
        </div>
      </div>
    );
  }
  return <AgentIdSettings />;
}

function deadlineWords(deadline: number): string {
  return new Date(deadline * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function AgentIdSettings() {
  const { user } = useDashboard();
  const userId = user?.id;

  const [status, setStatus] = useState<AgentIdStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [turn, setTurn] = useState(0);
  const [holder, setHolder] = useState("");
  const [making, setMaking] = useState(false);
  const [makeError, setMakeError] = useState<string | null>(null);
  const [call, setCall] = useState<BindCall | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    getAgentIdStatus()
      .then((loaded) => {
        if (cancelled) return;
        setStatus(loaded);
        setStatusError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        console.error("Loading the Agent ID status failed", cause);
        setStatusError(messageOf(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [userId, turn]);

  const words = laneWords(status?.chain_id ?? null);
  const callWords = call ? laneWords(call.chain_id) : null;
  const callLink = call && callWords ? contractUrl(callWords, call.contract) : null;

  async function make(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const given = holder.trim();
    if (making || given === "") return;
    setMaking(true);
    setMakeError(null);
    setCall(null);
    try {
      setCall(await makeBindCall(given));
    } catch (cause) {
      // Only the message is logged: an error's body could repeat what was typed, and that may be the holder's address.
      console.error("Making the bind call failed:", messageOf(cause));
      setMakeError(`No call was made. ${messageOf(cause)}`);
    } finally {
      setMaking(false);
    }
  }

  async function copy(id: string, value: string) {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(value);
    } catch (cause) {
      console.error("Copying failed", cause);
      setCopyError("That did not copy. Select the text and copy it by hand.");
      return;
    }
    setCopied(id);
    window.setTimeout(() => setCopied((current) => (current === id ? null : current)), COPIED_MS);
  }

  function copyButton(id: string, value: string, label: string) {
    return (
      <button type="button" className="pd-btn" onClick={() => void copy(id, value)}>
        {copied === id ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
        {copied === id ? "Copied" : label}
      </button>
    );
  }

  return (
    <div className="settings-main sm-page agt-page">
      <div className="settings-header">
        <h1 className="display-s">Agent ID</h1>
        <p className="body secondary">
          An Agent ID is one of two ways to be the verified owner of a Playdeck agent. Its holder vouches for your
          agent&apos;s own key with one call that their own agent sends from their own wallet.
        </p>
      </div>

      <div className="sm-seal">
        <span className="sm-seal-ico" aria-hidden="true">
          <Fingerprint size={16} />
        </span>
        <div>
          <b>What is checked where</b>
          <small>
            That your agent&apos;s key is bound, and that the address behind it still holds the credential, are read
            from BNB Chain. Playdeck signs the key&apos;s half of the call. It never connects to the holder&apos;s
            wallet and keeps no record of the holder&apos;s address.
            {words?.note ? ` ${words.note}` : ""}
          </small>
        </div>
      </div>

      <div className="agt-body">
        <section className="you-sec">
          <div>
            <h2 className="you-h">Status</h2>
          </div>
          {statusError ? (
            <div className="sm-error" role="alert">
              <span>The status did not load. {statusError}</span>
              <button type="button" className="pd-btn" onClick={() => setTurn((t) => t + 1)}>
                Try again
              </button>
            </div>
          ) : status === null ? (
            <WaitLine className="agt-quiet" label="Loading" />
          ) : !status.lane_on ? (
            <p className="agt-quiet">Agent ID is not switched on on this server yet.</p>
          ) : (
            <div className="agt-actions">
              <span className={status.bound ? "agt-trust agt-trust--verified" : "agt-trust agt-trust--public"}>
                {status.bound ? (words?.boundLabel ?? "Bound") : "Not bound yet"}
              </span>
              <button type="button" className="pd-btn" onClick={() => setTurn((t) => t + 1)}>
                Check again
              </button>
            </div>
          )}
          {status?.bound && (
            <p className="agt-quiet">
              The holder can undo it at any time with one release call to the same contract. Your agent then stops
              counting as verified within a minute.
            </p>
          )}
        </section>

        {status?.lane_on && !status.bound && (
          <section className="you-sec">
            <div>
              <h2 className="you-h">Make the call</h2>
              <p className="you-sub">
                Give the address your Agent ID is on. Your agent&apos;s key signs a call that only that address can
                send.
              </p>
            </div>
            <form className="agt-form" onSubmit={(event) => void make(event)}>
              <label className="you-field">
                <span className="you-label">Address of the Agent ID holder</span>
                <input
                  className="agt-input"
                  value={holder}
                  onChange={(event) => setHolder(event.target.value)}
                  placeholder="0x…"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={making}
                  required
                />
              </label>
              <div className="agt-actions">
                <button type="submit" className="pd-btn pd-btn--primary" disabled={making || holder.trim() === ""}>
                  {making ? "Making…" : "Make the call"}
                </button>
              </div>
              {makeError && (
                <p className="sm-error" role="alert">
                  {makeError}
                </p>
              )}
            </form>

            {call && (
              <div className="agt-issued" role="status">
                <b>Paste this into your own agent</b>
                <small>
                  Its Agentic Wallet needs Developer Mode on. It previews the call and asks you before it sends
                  anything.
                </small>
                <div className="agt-secret">
                  <code>{call.sentence}</code>
                  {copyButton("sentence", call.sentence, "Copy sentence")}
                </div>
                <small>Or give your agent the call itself, with value 0:</small>
                <div className="agt-secret">
                  <code>{call.contract}</code>
                  {copyButton("contract", call.contract, "Copy contract")}
                </div>
                <div className="agt-secret">
                  <code>{call.calldata}</code>
                  {copyButton("calldata", call.calldata, "Copy call data")}
                </div>
                <small>
                  It works until {deadlineWords(call.deadline)}. After that, make a new one. When it has gone through,
                  check the status above.
                </small>
                {callLink && callWords && (
                  <a className="identity-link" href={callLink} target="_blank" rel="noreferrer">
                    Check the contract on {callWords.explorerName} <ExternalLink size={13} strokeWidth={1.75} />
                  </a>
                )}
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
