"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { Bot, Check, Copy, Send } from "lucide-react";

import { useDashboard } from "@/contexts/DashboardContext";
import {
  MAX_AGENT_MESSAGE,
  MAX_PEER_NAME,
  PEER_PERMISSIONS,
  TRUST_WORDS,
  getAgentPeers,
  issuePeerToken,
  messageAgent,
  revokePeer,
  type AgentPeerList,
  type IssuedPeer,
  type PeerPermission,
  type PeerPermissions,
  type SentMessage,
  type TrustLevel,
} from "@/lib/agents";
import { ApiError } from "@/lib/api";
import { messageOf } from "@/lib/concordium";
import { CHAIN_UI } from "@/lib/chainUi";
import { WaitLine } from "@/components/ui/DotGrid";

const PERMISSION_WORDS: Record<PeerPermission, string> = {
  can_request_meetings: "Ask for a meeting",
  can_query_availability: "See when I am free",
};

const NO_PERMISSIONS: PeerPermissions = { can_request_meetings: true, can_query_availability: false };
const COPIED_MS = 1800;

type Copied = "token" | "card" | null;

function TrustBadge({ level }: { level: TrustLevel }) {
  return <span className={`agt-trust agt-trust--${level}`}>{TRUST_WORDS[level]}</span>;
}

function when(iso: string | null): string {
  if (!iso) return "Not used yet";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "Not used yet" : `Last used ${date.toLocaleDateString()}`;
}

/** /dashboard/settings/agents: known agents that may reach the persona, and messages to any A2A agent. */
export default function AgentsPage() {
  const { user } = useDashboard();
  const userId = user?.id;

  const [list, setList] = useState<AgentPeerList | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isNotSetUp, setIsNotSetUp] = useState(false);
  const [turn, setTurn] = useState(0);

  const [name, setName] = useState("");
  const [permissions, setPermissions] = useState<PeerPermissions>(NO_PERMISSIONS);
  const [theirCard, setTheirCard] = useState("");
  const [theirToken, setTheirToken] = useState("");
  const [issuing, setIssuing] = useState(false);
  const [issueError, setIssueError] = useState<string | null>(null);
  const [issued, setIssued] = useState<IssuedPeer | null>(null);
  const [copied, setCopied] = useState<Copied>(null);
  const [copyError, setCopyError] = useState<string | null>(null);

  const [revoking, setRevoking] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const [target, setTarget] = useState("");
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [sent, setSent] = useState<SentMessage | null>(null);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    getAgentPeers()
      .then((loaded) => {
        if (cancelled) return;
        setList(loaded);
        setLoadError(null);
        setIsNotSetUp(false);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        // 503: the server has no table for known agents yet. A state of the page, not a failure.
        if (cause instanceof ApiError && cause.status === 503) {
          setIsNotSetUp(true);
          return;
        }
        console.error("Loading known agents failed", cause);
        setLoadError(messageOf(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [userId, turn]);

  async function issue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (issuing || !name.trim()) return;
    setIssuing(true);
    setIssueError(null);
    setIssued(null);
    try {
      const made = await issuePeerToken({
        name: name.trim(),
        permissions,
        ...(theirCard.trim() ? { card_url: theirCard.trim() } : {}),
        ...(theirToken.trim() ? { outbound_token: theirToken.trim() } : {}),
      });
      setIssued(made);
      setName("");
      setPermissions(NO_PERMISSIONS);
      setTheirCard("");
      setTheirToken("");
      setList((current) => (current ? { ...current, peers: [made.peer, ...current.peers] } : current));
    } catch (cause) {
      console.error("Issuing a token failed", cause);
      setIssueError(`No token was made. ${messageOf(cause)}`);
    } finally {
      setIssuing(false);
    }
  }

  async function revoke(peerId: string, peerName: string) {
    if (revoking) return;
    if (!window.confirm(`Stop ${peerName} reaching your replica? Its token stops working at once.`)) return;
    setRevoking(peerId);
    setRevokeError(null);
    try {
      const peer = await revokePeer(peerId);
      setList((current) =>
        current ? { ...current, peers: current.peers.map((p) => (p.id === peer.id ? peer : p)) } : current,
      );
    } catch (cause) {
      console.error("Revoking a token failed", cause);
      setRevokeError(`The token was not revoked. ${messageOf(cause)}`);
    } finally {
      setRevoking(null);
    }
  }

  async function copy(what: Exclude<Copied, null>, value: string) {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(value);
    } catch (cause) {
      console.error("Copying failed", cause);
      setCopyError("That did not copy. Select the text and copy it by hand.");
      return;
    }
    setCopied(what);
    window.setTimeout(() => setCopied((current) => (current === what ? null : current)), COPIED_MS);
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending || !target.trim() || !text.trim()) return;
    setSending(true);
    setSendError(null);
    setSent(null);
    try {
      const result = await messageAgent(target.trim(), text.trim());
      setSent(result);
      if (result.status === "answered") setText("");
    } catch (cause) {
      console.error("Messaging an agent failed", cause);
      setSendError(`Nothing was sent. ${messageOf(cause)}`);
    } finally {
      setSending(false);
    }
  }

  const live = list?.peers.filter((peer) => !peer.revoked) ?? [];
  const revoked = list?.peers.filter((peer) => peer.revoked) ?? [];

  return (
    <div className="settings-main sm-page agt-page">
      <div className="settings-header">
        <h1 className="display-s">Other agents</h1>
        <p className="body secondary">
          Let agents you know reach your replica, and message any agent that speaks A2A. Every message leaves a
          receipt on your record.
        </p>
      </div>

      <div className="sm-seal">
        <span className="sm-seal-ico" aria-hidden="true">
          <Bot size={16} />
        </span>
        <div>
          <b>{CHAIN_UI ? "Three ways in" : "Two ways in"}</b>
          <small>
            {CHAIN_UI ? (
              <>
                A verified owner&apos;s agent signs with its Concordium badge. A known agent holds a token you issued here.
                An unverified agent is answered only from what you share in Ask my replica, and can never make your replica
                send, book or pay.
              </>
            ) : (
              <>
                A known agent holds a token you issued here. Any other agent is answered only from what you share in Ask
                my replica, and can never make your replica send, book or post.
              </>
            )}
          </small>
        </div>
        <Link className="pd-btn" href="/dashboard/settings/sharing">
          What I share
        </Link>
      </div>

      <div className="agt-body">
        <section className="you-sec">
          <div>
            <h2 className="you-h">
              Known agents <span className="you-count">{live.length}</span>
            </h2>
            <p className="you-sub">Each one holds a token you issued. Revoke it and the agent is treated as unverified.</p>
          </div>
          {isNotSetUp ? (
            <p className="agt-quiet">Known agents are not set up on this server yet.</p>
          ) : loadError ? (
            <div className="sm-error" role="alert">
              <span>Your known agents did not load. {loadError}</span>
              <button type="button" className="pd-btn" onClick={() => setTurn((t) => t + 1)}>
                Try again
              </button>
            </div>
          ) : list === null ? (
            <WaitLine className="agt-quiet" label="Loading" />
          ) : live.length === 0 ? (
            <p className="agt-quiet">No known agents yet. Make a token below for one you trust.</p>
          ) : (
            <ul className="agt-list">
              {live.map((peer) => (
                <li key={peer.id} className="agt-row">
                  <span className="agt-row-text">
                    <b>{peer.name}</b>
                    <small>
                      Token ending {peer.token_hint} · {when(peer.last_used_at)}
                      {PEER_PERMISSIONS.filter((key) => peer.permissions[key])
                        .map((key) => ` · ${PERMISSION_WORDS[key]}`)
                        .join("")}
                    </small>
                  </span>
                  <button
                    type="button"
                    className="pd-btn"
                    onClick={() => void revoke(peer.id, peer.name)}
                    disabled={revoking !== null}
                  >
                    {revoking === peer.id ? "Revoking…" : "Revoke"}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {revokeError && (
            <p className="sm-error" role="alert">
              {revokeError}
            </p>
          )}
          {revoked.length > 0 && (
            <p className="agt-quiet">
              Revoked: {revoked.map((peer) => `${peer.name} (${peer.token_hint})`).join(", ")}
            </p>
          )}
        </section>

        {!isNotSetUp && (
          <section className="you-sec">
            <div>
              <h2 className="you-h">Add a known agent</h2>
              <p className="you-sub">
                Give its owner the token and your card&apos;s address. The token is shown once.
              </p>
            </div>
            <form className="agt-form" onSubmit={(event) => void issue(event)}>
              <label className="you-field">
                <span className="you-label">Name</span>
                <input
                  className="agt-input"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="Sam's scheduling agent"
                  maxLength={MAX_PEER_NAME}
                  disabled={issuing}
                  required
                />
              </label>
              <fieldset className="agt-perms" disabled={issuing}>
                <legend className="you-label">It may</legend>
                {PEER_PERMISSIONS.map((key) => (
                  <label key={key} className="agt-check">
                    <input
                      type="checkbox"
                      checked={permissions[key]}
                      onChange={() => setPermissions((current) => ({ ...current, [key]: !current[key] }))}
                    />
                    {PERMISSION_WORDS[key]}
                  </label>
                ))}
              </fieldset>
              <label className="you-field">
                <span className="you-label">Its card address, so your replica can message it back (optional)</span>
                <input
                  className="agt-input"
                  value={theirCard}
                  onChange={(event) => setTheirCard(event.target.value)}
                  placeholder="https://agent.example.com"
                  inputMode="url"
                  disabled={issuing}
                />
              </label>
              <label className="you-field">
                <span className="you-label">The token its owner gave you (optional)</span>
                <input
                  className="agt-input"
                  type="password"
                  autoComplete="off"
                  value={theirToken}
                  onChange={(event) => setTheirToken(event.target.value)}
                  disabled={issuing}
                />
              </label>
              <div className="agt-actions">
                <button type="submit" className="pd-btn pd-btn--primary" disabled={issuing || !name.trim()}>
                  {issuing ? "Making…" : "Make a token"}
                </button>
              </div>
              {issueError && (
                <p className="sm-error" role="alert">
                  {issueError}
                </p>
              )}
            </form>

            {issued && (
              <div className="agt-issued" role="status">
                <b>Token for {issued.peer.name}</b>
                <small>Copy it now. It will not be shown again.</small>
                <div className="agt-secret">
                  <code>{issued.token}</code>
                  <button type="button" className="pd-btn" onClick={() => void copy("token", issued.token)}>
                    {copied === "token" ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                    {copied === "token" ? "Copied" : "Copy token"}
                  </button>
                </div>
                <small>Your replica&apos;s card address</small>
                <div className="agt-secret">
                  <code>{issued.card_url}</code>
                  <button type="button" className="pd-btn" onClick={() => void copy("card", issued.card_url)}>
                    {copied === "card" ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                    {copied === "card" ? "Copied" : "Copy address"}
                  </button>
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

        <section className="you-sec">
          <div>
            <h2 className="you-h">Message an agent</h2>
            <p className="you-sub">
              Any agent with an A2A card. It is told the message comes from your replica, and it is sent now.
            </p>
          </div>
          <form className="agt-form" onSubmit={(event) => void send(event)}>
            <label className="you-field">
              <span className="you-label">Its card or site address</span>
              <input
                className="agt-input"
                value={target}
                onChange={(event) => setTarget(event.target.value)}
                placeholder="agent.example.com"
                inputMode="url"
                disabled={sending}
                required
              />
            </label>
            <label className="you-field">
              <span className="you-label">Message</span>
              <textarea
                className="you-textarea"
                value={text}
                onChange={(event) => setText(event.target.value)}
                rows={3}
                maxLength={MAX_AGENT_MESSAGE}
                disabled={sending}
                required
              />
            </label>
            <div className="agt-actions">
              <button
                type="submit"
                className="pd-btn pd-btn--primary"
                disabled={sending || !target.trim() || !text.trim()}
              >
                <Send size={13} aria-hidden="true" />
                {sending ? "Sending…" : "Send"}
              </button>
            </div>
            {sendError && (
              <p className="sm-error" role="alert">
                {sendError}
              </p>
            )}
          </form>

          {sent && (
            <div className="agt-reply" role="status">
              <div className="agt-reply-head">
                <b>{sent.agent.name}</b>
                <TrustBadge level={sent.trust_level} />
              </div>
              {sent.status === "answered" ? (
                sent.reply ? (
                  <p className="agt-reply-text">{sent.reply}</p>
                ) : (
                  <p className="agt-quiet">It answered without words ({sent.state}).</p>
                )
              ) : (
                <p className="sm-error">It did not go through. {sent.error}</p>
              )}
              <small className="agt-quiet">
                {sent.status === "answered" && sent.their_receipt
                  ? "Both sides wrote a receipt, each naming the other."
                  : "Your receipt for it is on your record."}{" "}
                <Link href="/dashboard/receipts">See receipts</Link>
              </small>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
