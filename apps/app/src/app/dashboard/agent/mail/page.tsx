"use client";

import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import Link from "next/link";
import { Bot } from "lucide-react";

import { WaitLine } from "@/components/ui/DotGrid";
import { useDashboard } from "@/contexts/DashboardContext";
import { getAgent, type AgentOverview } from "@/lib/agent-console";
import {
  DELIVERY_WORDS,
  HELD_WORDS,
  getKnownSenders,
  getMailbox,
  plainAddress,
  putKnownSenders,
  receivedWords,
  setMailState,
  withSender,
  withoutSender,
  type AgentMail,
  type KnownSenders,
  type Mailbox,
  type MailState,
} from "@/lib/agent-mail";
import { CHAIN_UI } from "@/lib/chainUi";
import { messageOf } from "@/lib/concordium";
import { AgentFrame, LoadFailed, Seal, SwitchedOff } from "../AgentFrame";

const TITLE = "Mail";
const INTRO =
  "Your agent's own address. Mail from your known senders reaches your agent once the sender is confirmed. " +
  "Everything else waits here for you, and your agent never reads it. Your agent sends a mail only after you say yes.";

/** /dashboard/agent/mail: the agent's address, its held and known mail, and the owner's known senders. */
export default function MailRoute() {
  if (!CHAIN_UI) return <SwitchedOff title={TITLE} />;
  return <MailPage />;
}

interface PageData {
  overview: AgentOverview;
  /** Null when there is no live agent to ask about. */
  mailbox: Mailbox | null;
  senders: KnownSenders | null;
}

/** The agent first, then its mail and known senders, asked about only for a live agent, as the other pages do. */
async function loadPage(): Promise<PageData> {
  const overview = await getAgent();
  const { agent } = overview;
  const live = overview.configured && overview.level !== "off" && agent !== null && agent.state !== "creating";
  if (!live) return { overview, mailbox: null, senders: null };
  const [mailbox, senders] = await Promise.all([getMailbox(), getKnownSenders()]);
  return { overview, mailbox, senders };
}

function MailPage() {
  const { user } = useDashboard();
  const userId = user?.id;

  const [data, setData] = useState<PageData | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Each load is a turn; a turn is settled once its answer, or its failure, is in.
  const [turn, setTurn] = useState(0);
  const [settledTurn, setSettledTurn] = useState(-1);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    loadPage()
      .then((loaded) => {
        if (cancelled) return;
        setData(loaded);
        setLoadError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        console.error("Loading your agent's mail failed", cause);
        setLoadError(messageOf(cause));
      })
      .finally(() => {
        if (!cancelled) setSettledTurn(turn);
      });
    return () => {
      cancelled = true;
    };
  }, [userId, turn]);

  const reload = useCallback(() => setTurn((current) => current + 1), []);
  const loading = settledTurn !== turn;

  return (
    <AgentFrame title={TITLE} intro={INTRO}>
      {loadError && <LoadFailed message={loadError} busy={loading} onRetry={reload} />}
      {data === null ? (
        !loadError && <WaitLine className="agt-quiet" label="Loading" />
      ) : (
        <div className="agt-body">
          <PageBody data={data} loading={loading} onChanged={reload} />
        </div>
      )}
    </AgentFrame>
  );
}

function PageBody({ data, loading, onChanged }: { data: PageData; loading: boolean; onChanged: () => void }) {
  const { overview, mailbox, senders } = data;
  const { agent } = overview;
  if (!overview.configured) {
    return <p className="sm-none">Agents with their own address are not switched on here yet.</p>;
  }
  if (overview.level === "off") {
    return <p className="sm-none">Your agent is switched off on Concordium, so it takes no mail. That is for good.</p>;
  }
  if (agent === null) {
    return (
      <section className="you-sec">
        <p className="sm-none">You have no agent yet, so there is no mailbox.</p>
        <div className="agt-actions">
          {overview.level === "visitor" ? (
            <Link className="pd-btn pd-btn--primary" href="/dashboard/settings/identity">
              Verify as the owner
            </Link>
          ) : (
            <Link className="pd-btn pd-btn--primary" href="/dashboard/agent">
              Choose a name
            </Link>
          )}
        </div>
      </section>
    );
  }
  if (mailbox === null || senders === null) {
    return (
      <Seal
        icon={<Bot size={16} />}
        title={agent.name}
        line="Setting up your agent has not finished, so it has no mailbox yet."
        aside={
          <Link className="pd-btn pd-btn--primary" href="/dashboard/agent">
            Finish setting up
          </Link>
        }
      />
    );
  }
  if (mailbox.address === null) {
    return <p className="sm-none">Mail for agents is not switched on here yet.</p>;
  }
  return (
    <Mail
      address={mailbox.address}
      mailbox={mailbox}
      senders={senders}
      stopped={agent.stopped}
      verified={overview.level === "verified" || overview.level === "facts"}
      loading={loading}
      onChanged={onChanged}
    />
  );
}

interface MailProps {
  address: string;
  mailbox: Mailbox;
  senders: KnownSenders;
  stopped: boolean;
  verified: boolean;
  loading: boolean;
  onChanged: () => void;
}

/** Every change on the page goes through `act`, one at a time, and the page loads again after it. */
function Mail({ address, mailbox, senders, stopped, verified, loading, onChanged }: MailProps) {
  const [working, setWorking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  async function act(key: string, change: () => Promise<unknown>, after: string | null, failed: string) {
    if (working !== null || loading) return;
    setWorking(key);
    setError(null);
    setDone(null);
    try {
      await change();
      setDone(after);
    } catch (cause) {
      console.error("Changing your agent's mail failed", cause);
      setError(`${failed} ${messageOf(cause)}`);
    } finally {
      setWorking(null);
      onChanged();
    }
  }

  const busy = working !== null || loading;
  const known = new Set(senders.known_senders);
  const byState = (state: MailState) => mailbox.mail.filter((mail) => mail.state === state);

  const setState = (mail: AgentMail, state: MailState) =>
    void act(`${mail.id}:${state}`, () => setMailState(mail.id, state), null, "Nothing changed.");
  const addSender = (sender: string) =>
    void act(
      `sender:${sender}`,
      () => putKnownSenders(withSender(senders.known_senders, sender)),
      `${sender} is a known sender now. Their next mail goes to your agent; mail already held stays held.`,
      "Nothing changed.",
    );
  const removeSender = (sender: string) =>
    void act(
      `sender:${sender}`,
      () => putKnownSenders(withoutSender(senders.known_senders, sender)),
      `${sender} is no longer a known sender. Their next mail waits here for you.`,
      "Nothing changed.",
    );

  return (
    <>
      <section className="you-sec">
        <div>
          <h2 className="you-h">Address</h2>
          <p className="you-sub">
            <b>{address}</b>
          </p>
        </div>
        {stopped && (
          <p className="agt-quiet">
            Your agent is stopped, so all mail waits here for you and none is sent.{" "}
            <Link className="text-link" href="/dashboard/agent">
              Resume it
            </Link>{" "}
            to change that.
          </p>
        )}
        {!verified && (
          <p className="agt-quiet">
            Your agent reads mail only once you are a verified owner.{" "}
            <Link className="text-link" href="/dashboard/settings/identity">
              Verify as the owner
            </Link>
            .
          </p>
        )}
      </section>

      {(error || done) && (
        <p className={error ? "sm-error" : "you-line you-line--ok"} role={error ? "alert" : "status"}>
          {error ?? done}
        </p>
      )}

      <MailSection
        title="Held for you"
        line={`${mailbox.held} held. Your agent has not read these. Read them here, mark them done, or add the sender to your known senders.`}
        empty="Nothing is held."
        mails={byState("held")}
        render={(mail) => (
          <>
            {mail.from !== "" && mail.held_reason === "sender" && !known.has(mail.from) && (
              <button type="button" className="pd-btn" onClick={() => addSender(mail.from)} disabled={busy}>
                {working === `sender:${mail.from}` ? "Adding…" : "Add to known senders"}
              </button>
            )}
            <button type="button" className="pd-btn" onClick={() => setState(mail, "done")} disabled={busy}>
              {working === `${mail.id}:done` ? "Marking…" : "Done"}
            </button>
          </>
        )}
      />

      <MailSection
        title="From known senders"
        line="Your agent read these and told you about each one in a chat of its own. Any reply it drafted waits for your yes."
        empty="No mail from known senders yet."
        mails={byState("known")}
        render={(mail) => (
          <button type="button" className="pd-btn" onClick={() => setState(mail, "done")} disabled={busy}>
            {working === `${mail.id}:done` ? "Marking…" : "Done"}
          </button>
        )}
      />

      <MailSection
        title="Done"
        line="Mail you are finished with. Open one again to move it back."
        empty="Nothing is marked done."
        mails={byState("done")}
        render={(mail) => (
          <button type="button" className="pd-btn" onClick={() => setState(mail, mail.arrived_as)} disabled={busy}>
            {working === `${mail.id}:${mail.arrived_as}` ? "Opening…" : "Open again"}
          </button>
        )}
      />

      <SendersSection
        senders={senders}
        busy={busy}
        working={working}
        onAdd={addSender}
        onRemove={removeSender}
      />
    </>
  );
}

interface MailSectionProps {
  title: string;
  line: string;
  empty: string;
  mails: AgentMail[];
  render: (mail: AgentMail) => ReactNode;
}

function MailSection({ title, line, empty, mails, render }: MailSectionProps) {
  return (
    <section className="you-sec">
      <div>
        <h2 className="you-h">{title}</h2>
        <p className="you-sub">{line}</p>
      </div>
      {mails.length === 0 ? (
        <p className="sm-none">{empty}</p>
      ) : (
        <ul className="agt-list">
          {mails.map((mail) => (
            <MailRow key={mail.id} mail={mail} actions={render(mail)} />
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * One mail: subject, sender, when, and why it was held or how it reached the agent. Its text opens below on request.
 * Every word of it is the sender's, so each part is isolated with <bdi>: right-to-left marks in one cannot reorder
 * the rest of the line.
 */
function MailRow({ mail, actions }: { mail: AgentMail; actions: ReactNode }) {
  const [open, setOpen] = useState(false);
  const outcome = mail.arrived_as === "known" && mail.delivery !== null ? DELIVERY_WORDS[mail.delivery] : null;
  return (
    <li className="agt-row">
      <div className="agt-row-text">
        <b>
          <bdi>{mail.subject || "(no subject)"}</bdi>
        </b>
        <span className="sm-meta">
          <span>
            From <bdi>{mail.from || "an unnamed sender"}</bdi>
          </span>
          <span>{receivedWords(mail.received_at)}</span>
          {mail.arrived_as === "held" && mail.held_reason !== null && <span>{HELD_WORDS[mail.held_reason]}</span>}
        </span>
        {open && (
          <p className="agt-reply-text">
            <bdi>{mail.excerpt || "This mail has no text."}</bdi>
          </p>
        )}
        {open && mail.excerpt_truncated && <small>Only the start of a long mail is kept.</small>}
      </div>
      {outcome && <span className={outcome.pill}>{outcome.words}</span>}
      <button type="button" className="pd-btn" onClick={() => setOpen((current) => !current)} aria-expanded={open}>
        {open ? "Hide" : "Read"}
      </button>
      {actions}
    </li>
  );
}

interface SendersSectionProps {
  senders: KnownSenders;
  busy: boolean;
  working: string | null;
  onAdd: (sender: string) => void;
  onRemove: (sender: string) => void;
}

function SendersSection({ senders, busy, working, onAdd, onRemove }: SendersSectionProps) {
  const [draft, setDraft] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const list = senders.known_senders;
  const full = list.length >= senders.limit;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const address = plainAddress(draft);
    if (address === null) {
      setProblem("Write one mail address, like name@example.com.");
      return;
    }
    if (list.includes(address)) {
      setProblem("That sender is on your list already.");
      return;
    }
    setProblem(null);
    setDraft("");
    onAdd(address);
  }

  return (
    <section className="you-sec">
      <div>
        <h2 className="you-h">Known senders</h2>
        <p className="you-sub">
          {list.length} of {senders.limit}. Mail from these addresses reaches your agent when the sender is confirmed.
          A mail that only looks like it comes from one of them waits here for you.
        </p>
      </div>
      {list.length === 0 ? (
        <p className="sm-none">No known senders yet, so all mail waits here for you.</p>
      ) : (
        <ul className="agt-list">
          {list.map((sender) => (
            <li key={sender} className="agt-row">
              <div className="agt-row-text">
                <b>{sender}</b>
              </div>
              <button type="button" className="pd-btn you-btn-danger" onClick={() => onRemove(sender)} disabled={busy}>
                {working === `sender:${sender}` ? "Removing…" : "Remove"}
              </button>
            </li>
          ))}
        </ul>
      )}
      <form className="agt-form" onSubmit={submit} noValidate>
        <label className="you-field">
          <span className="you-label">Add a sender</span>
          <input
            className="agt-input"
            type="email"
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value);
              setProblem(null);
            }}
            placeholder="name@example.com"
            autoComplete="off"
            disabled={busy || full}
          />
        </label>
        <div className="agt-actions">
          <button type="submit" className="pd-btn pd-btn--primary" disabled={busy || full}>
            Add sender
          </button>
        </div>
        {full && <p className="you-line">Your list is full. Remove a sender to add another.</p>}
        {problem && (
          <p className="sm-error" role="alert">
            {problem}
          </p>
        )}
      </form>
    </section>
  );
}
