"use client";

import { useState, type ReactNode } from "react";
import Image from "next/image";
import Link from "next/link";
import { Check, Hourglass, Moon, X } from "@/components/ui/icons";
import { Face } from "@/components/ui/Face";
import { messageOf } from "@/lib/concordium";
import { shortOf } from "@/lib/receipts";
import {
  ago,
  countdown,
  stopStep,
  type DoneStep,
  type NextStep,
  type Overnight,
  type OvernightItem,
  type Peer,
  type Steps,
} from "@/lib/network";

// The apps a step can name, which are the ones with a logo in /public/apps.
const APP_LOGOS = new Set(["calendar", "drive", "github", "gmail", "linkedin", "notion", "telegram", "x"]);

const TIME = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });

function AppMark({ app, fallback }: { app: string | null; fallback: ReactNode }) {
  if (app && APP_LOGOS.has(app)) {
    return (
      <span className="net-step-ico">
        <Image src={`/apps/${app}.svg`} alt="" width={14} height={14} unoptimized />
      </span>
    );
  }
  return <span className="net-step-ico">{fallback}</span>;
}

/** What stopping does, said before the owner confirms it. */
const STOP_WORDS: Record<NextStep["kind"], string> = {
  approval: "Decline this? Your agent will not do it.",
  meeting: "Cancel this meeting? It comes off the calendars Playdeck added it to.",
};

function StopControl({ step, onStopped }: { step: NextStep; onStopped: () => void }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await stopStep(step);
      onStopped();
    } catch (cause) {
      console.warn("stopping a planned step failed", cause);
      setError(messageOf(cause));
      setBusy(false);
    }
  };

  if (!asking) {
    return (
      <button type="button" className="pd-btn net-stop" onClick={() => setAsking(true)}>
        Stop
      </button>
    );
  }
  return (
    <div className="net-stop-ask" role="group" aria-label="Stop this">
      <p>{STOP_WORDS[step.kind]}</p>
      <div>
        <button type="button" className="pd-btn net-stop-yes" onClick={() => void confirm()} disabled={busy}>
          {busy ? "Stopping…" : "Stop it"}
        </button>
        <button type="button" className="pd-btn" onClick={() => setAsking(false)} disabled={busy}>
          Keep it
        </button>
      </div>
      {error && (
        <p className="net-stop-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function NextRow({ step, now, onStopped }: { step: NextStep; now: number; onStopped: () => void }) {
  const when = step.due_at ? countdown(step.due_at, now) : "";
  return (
    <li className="net-step">
      <AppMark app={step.app} fallback={<Hourglass size={13} aria-hidden="true" />} />
      <div className="net-step-body">
        <b>{step.title}</b>
        {when && (
          <small>
            {step.due === "starts" ? `Starts ${when}` : `Needs you: your answer. Lapses ${when}`}
          </small>
        )}
      </div>
      <StopControl step={step} onStopped={onStopped} />
    </li>
  );
}

function DoneRow({ step }: { step: DoneStep }) {
  const failed = step.outcome !== "done";
  return (
    <li className="net-step">
      <AppMark
        app={step.app}
        fallback={failed ? <X size={13} aria-hidden="true" /> : <Check size={13} aria-hidden="true" />}
      />
      <div className="net-step-body">
        <b>{step.title}</b>
        <small>
          {step.at && <time dateTime={step.at}>{TIME.format(new Date(step.at))}</time>}
          <ReceiptLink hash={step.receipt} />
        </small>
      </div>
    </li>
  );
}

function ReceiptLink({ hash }: { hash: string }) {
  return (
    <Link href={`/dashboard/receipts?receipt=${hash}`} className="net-receipt">
      receipt <code>{shortOf(hash)}</code>
    </Link>
  );
}

function OvernightRow({ item }: { item: OvernightItem }) {
  return (
    <li className="net-step">
      <AppMark app={item.app} fallback={<Moon size={13} aria-hidden="true" />} />
      <div className="net-step-body">
        <b>{item.title}</b>
        {(item.detail || item.receipt) && (
          <small>
            {item.detail && <span className="net-night-detail">{item.detail}</span>}
            {item.receipt && <ReceiptLink hash={item.receipt} />}
          </small>
        )}
      </div>
    </li>
  );
}

/** Last night's work, set apart inside Done: the night job only prepares, so nothing here went out. */
function OvernightGroup({ overnight }: { overnight: Overnight }) {
  return (
    <div className="net-night">
      <h3>
        <Moon size={12} aria-hidden="true" />
        Overnight{overnight.window ? `, ${overnight.window}` : ""}
      </h3>
      <p className="net-quiet">Prepared while you slept. Nothing was sent, booked or paid.</p>
      <ul>
        {overnight.items.map((item) => (
          <OvernightRow key={item.id} item={item} />
        ))}
      </ul>
      {overnight.receipt && (
        <p className="net-night-run">
          The whole night: <ReceiptLink hash={overnight.receipt} />
        </p>
      )}
    </div>
  );
}

interface ActivityProps {
  steps: Steps | null;
  error: string | null;
  peersById: Map<string, Peer>;
  now: number;
  onChanged: () => void;
}

/** Working now, Next, Done: what the persona is doing, what it will do and when, and what it did, with receipts. */
export function Activity({ steps, error, peersById, now, onChanged }: ActivityProps) {
  if (!steps) {
    return <p className="pd-empty">{error ? `The activity did not load: ${error}` : "Loading…"}</p>;
  }

  return (
    <>
      <h2 className="net-side-title">Activity</h2>
      {error && (
        <p className="net-stale" role="status">
          Showing the last activity that loaded. {error}
        </p>
      )}

      <section className="net-band" aria-labelledby="net-now">
        <h3 id="net-now">Working now</h3>
        {steps.now.length === 0 ? (
          <p className="net-quiet">Nothing in progress.</p>
        ) : (
          <ul>
            {steps.now.map((step) => {
              const peer = step.peer_agent_id ? peersById.get(step.peer_agent_id) : undefined;
              return (
                <li key={step.id} className="net-step net-step--now">
                  <Face
                    seed={step.peer_agent_id}
                    name={peer?.name}
                    src={peer?.face}
                    size={26}
                    kind={peer?.kind === "service" ? "service" : "person"}
                    trust={peer?.trust}
                    active
                  />
                  <div className="net-step-body">
                    <b>{step.title}</b>
                    {step.started_at && <small>Asked {ago(step.started_at, now)}</small>}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="net-band" aria-labelledby="net-next">
        <h3 id="net-next">Next</h3>
        {steps.next.length === 0 ? (
          <p className="net-quiet">Nothing planned. Approvals and meetings your agent lines up show here, where you can stop them.</p>
        ) : (
          <ul>
            {steps.next.map((step) => (
              <NextRow key={`${step.kind}:${step.id}`} step={step} now={now} onStopped={onChanged} />
            ))}
          </ul>
        )}
      </section>

      <section className="net-band" aria-labelledby="net-done">
        <h3 id="net-done">Done</h3>
        {steps.done.length === 0 && !steps.overnight ? (
          <p className="net-quiet">Nothing yet. Each thing your agent does shows up here with its receipt.</p>
        ) : steps.done.length === 0 ? null : (
          <ul>
            {steps.done.map((step) => (
              <DoneRow key={step.id} step={step} />
            ))}
          </ul>
        )}
        {/* Newest first: what the persona did today sits above what it prepared last night. */}
        {steps.overnight && <OvernightGroup overnight={steps.overnight} />}
        <Link href="/dashboard/receipts" className="pd-btn net-all-receipts">
          See all receipts
        </Link>
      </section>
    </>
  );
}
