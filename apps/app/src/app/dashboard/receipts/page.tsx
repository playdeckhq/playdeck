"use client";

import { useEffect, useMemo, useState } from "react";
import Image from "next/image";
import { BookOpen, Check, Coins, Compass, Download, ExternalLink, Fingerprint, Globe, Inbox, KeyRound, Link2, RefreshCw, Search, ShieldCheck, ShieldQuestion, ShieldX, X } from "@/components/ui/icons";
import { AgentFigure } from "@/components/ui/AgentFigure";
import { FirstSteps, type FirstStep } from "@/components/ui/FirstSteps";
import { DotGrid, PageWait } from "@/components/ui/DotGrid";

import { useDashboard } from "@/contexts/DashboardContext";
import { agentIdCaller } from "@/lib/agent-id";
import { messageOf } from "@/lib/concordium";
import { explorerRegisteredData, explorerTransaction } from "@/lib/explorer";
import { downloadRecord, type RecordForm } from "@/lib/record-export";
import { CHAIN_UI } from "@/lib/chainUi";
import {
  callDoor,
  checkReceipt,
  FIRST_RECEIPT,
  getReceipts,
  PAYMENT_REQUIRED,
  shortOf,
  verdictOf,
  wordsFor,
  type CallDoor,
  type Receipt,
  type ReceiptCheck,
  type ReceiptGroup,
  type Receipts,
} from "@/lib/receipts";

type Filter = "all" | ReceiptGroup;

const FILTERS: { value: Filter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "you", label: "You decided" },
  { value: "rule", label: "Your rules decided" },
  { value: "refused", label: "Turned away" },
];


const TIME = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
const DAY = new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long" });
const MOMENT = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "long",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

/** A row as the page shows it: the receipt, its words, and the text the search box looks through. */
interface Row {
  receipt: Receipt;
  what: string;
  why: string;
  /** `why` as the row's pill says it, without the accounts and digests a rule names. The pane shows them. */
  chip: string;
  group: ReceiptGroup;
  when: Date;
  haystack: string;
}

function toRow(receipt: Receipt): Row {
  const words = wordsFor(receipt);
  const agent = receipt.kind === "call" ? receipt.agent : null;
  const person = receipt.kind === "call" ? receipt.person : null;
  const written = receipt.kind === "call" ? null : receipt.what;
  const haystack = [
    words.what,
    written,
    words.why,
    receipt.hash,
    agent?.badge,
    agent?.owner_account,
    person?.owner,
    person?.key,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return { receipt, ...words, chip: wordsFor(receipt, { brief: true }).why, when: new Date(receipt.at), haystack };
}

// The apps a receipt can name, which are the ones with a logo in /public/apps.
const APP_LOGOS = new Set(["calendar", "drive", "github", "gmail", "linkedin", "notion", "slack", "telegram", "x"]);

// The shield is for a caller Concordium vouches for, and for nobody else. Every other door has a mark of its own,
// so a row never borrows that standing by its picture.
const DOOR_ICON: Record<CallDoor, typeof ShieldCheck> = {
  verified: ShieldCheck,
  "agent-id": Fingerprint,
  peer: KeyRound,
  public: Globe,
  unchecked: ShieldQuestion,
  unknown: ShieldQuestion,
};

/** The small tile that starts a row: the app's logo when the receipt is about an app, else a mark for what was decided. */
function Mark({ row }: { row: Row }) {
  const { receipt } = row;
  if (receipt.kind !== "call" && receipt.app && APP_LOGOS.has(receipt.app)) {
    return (
      <span className="pd-rec-ico">
        <Image src={`/apps/${receipt.app}.svg`} alt="" width={14} height={14} unoptimized />
      </span>
    );
  }
  if (row.group === "refused") {
    return (
      <span className="pd-rec-ico pd-rec-ico--stop">
        <ShieldX size={14} />
      </span>
    );
  }
  if (receipt.kind === "call" && receipt.reason === PAYMENT_REQUIRED) {
    return (
      <span className="pd-rec-ico pd-rec-ico--pay">
        <Coins size={14} />
      </span>
    );
  }
  if (receipt.kind === "call") {
    const DoorIcon = DOOR_ICON[callDoor(receipt)];
    return (
      <span className="pd-rec-ico pd-rec-ico--door">
        <DoorIcon size={14} />
      </span>
    );
  }
  if (receipt.payment) {
    return (
      <span className="pd-rec-ico pd-rec-ico--pay">
        <Coins size={14} />
      </span>
    );
  }
  return receipt.outcome === "done" ? (
    <span className="pd-rec-ico pd-rec-ico--done">
      <Check size={14} />
    </span>
  ) : (
    <span className="pd-rec-ico">
      <X size={14} />
    </span>
  );
}

/** The colour of the pill that says who decided: green for the owner's yes, red for a refusal, grey otherwise. */
function pillClass(row: Row): string {
  if (row.group === "refused") return "pd-pill pd-pill--stop";
  if (row.receipt.kind === "call" && row.receipt.person && agentIdCaller(row.receipt.person).known) return "pd-pill pd-pill--agentid";
  if (row.group === "you" && row.receipt.kind !== "call" && row.receipt.outcome === "done") return "pd-pill pd-pill--ok";
  return "pd-pill";
}

/** "Today", "Yesterday", or the day written out. */
function dayOf(when: Date, now: Date): string {
  const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(when).setHours(0, 0, 0, 0)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return DAY.format(when);
}

/** Rows that share a day, in the order they came. */
function byDay(rows: Row[]): { day: string; rows: Row[] }[] {
  const now = new Date();
  const groups: { day: string; rows: Row[] }[] = [];
  for (const row of rows) {
    const day = dayOf(row.when, now);
    const last = groups[groups.length - 1];
    if (last && last.day === day) last.rows.push(row);
    else groups.push({ day, rows: [row] });
  }
  return groups;
}

/** The button that has one receipt checked against the chain, and what the check found. */
function ChainCheck({ userId, hash }: { userId: string; hash: string }) {
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<{ sound: boolean; text: string } | null>(null);

  async function run() {
    setChecking(true);
    try {
      const check: ReceiptCheck = await checkReceipt(userId, hash);
      setResult({ sound: check.sound, text: verdictOf(check) });
    } catch (cause) {
      setResult({ sound: false, text: `The check could not be run: ${messageOf(cause)}` });
    } finally {
      setChecking(false);
    }
  }

  return (
    <>
      <button type="button" className="pd-btn pd-btn--primary" onClick={() => void run()} disabled={checking}>
        {checking ? "Checking…" : "Check on chain"}
      </button>
      {result && (
        <p className={`pd-check${result.sound ? " is-sound" : ""}`} role="status">
          {result.sound && <Check size={13} aria-hidden="true" />}
          {result.text}
        </p>
      )}
    </>
  );
}

function Detail({ row, userId }: { row: Row; userId: string }) {
  const { receipt } = row;
  const holder = receipt.kind === "call" && receipt.person ? { ...agentIdCaller(receipt.person), owner: receipt.person.owner } : null;
  return (
    // Keyed by the receipt, so picking another one fades its details in.
    <aside className="pd-recside" key={receipt.hash} aria-label="The selected receipt">
      <p className="pd-recside-top">
        Receipt<code title={receipt.hash}>{shortOf(receipt.hash)}</code>
      </p>
      <h2 className="pd-h">{receipt.kind !== "call" && receipt.what.trim() ? receipt.what : row.what}</h2>
      <dl className="pd-kv">
        <div>
          <dt>Decided by</dt>
          <dd>{row.why}</dd>
        </div>
        <div>
          <dt>When</dt>
          <dd>{MOMENT.format(row.when)}</dd>
        </div>
        {CHAIN_UI && receipt.kind === "call" && receipt.agent && (
          <div>
            <dt>Agent</dt>
            <dd>
              <code>{receipt.agent.badge}</code>
              {receipt.agent.owner_account && (
                <small title={receipt.agent.owner_account}>Owned by {shortOf(receipt.agent.owner_account, 6)}</small>
              )}
            </dd>
          </div>
        )}
        {receipt.kind === "call" && receipt.peer && (
          <div>
            <dt>Known agent</dt>
            <dd>
              <code title={receipt.peer}>{shortOf(receipt.peer)}</code>
              <small>
                {CHAIN_UI
                  ? "It showed a token you issued. Playdeck checked the token; nothing about it is read from a chain."
                  : "It showed a token you issued. Playdeck checked the token."}
              </small>
            </dd>
          </div>
        )}
        {CHAIN_UI && holder && (
          <div>
            <dt>{holder.known ? <span className="pd-pill pd-pill--agentid">{holder.label}</span> : holder.label}</dt>
            <dd>
              <code title={holder.owner}>{holder.holder}</code>
              <small>
                On {holder.chainName}. The gate read this from that chain. This agent has no verified owner on Concordium.
              </small>
              {holder.ledgerUrl && (
                <a href={holder.ledgerUrl} target="_blank" rel="noreferrer">
                  The ledger on {holder.explorerName}
                </a>
              )}
            </dd>
          </div>
        )}
        {CHAIN_UI && receipt.kind !== "call" && receipt.transaction && (
          <div>
            <dt>Signed in</dt>
            <dd>
              <a href={explorerTransaction(receipt.transaction)} target="_blank" rel="noreferrer">
                <code title={receipt.transaction}>{shortOf(receipt.transaction)}</code>
              </a>
              <small>A call you signed on Concordium testnet</small>
            </dd>
          </div>
        )}
        {CHAIN_UI && receipt.kind !== "call" && receipt.payment && (
          <div>
            <dt>Paid in</dt>
            <dd>
              <a href={explorerTransaction(receipt.payment)} target="_blank" rel="noreferrer">
                <code title={receipt.payment}>{shortOf(receipt.payment)}</code>
              </a>
              <small>A transfer on Concordium testnet, fee paid by a sponsor</small>
            </dd>
          </div>
        )}
        <div>
          <dt>Previous</dt>
          <dd>
            {receipt.previous === FIRST_RECEIPT ? (
              "The first receipt"
            ) : (
              <>
                <code title={receipt.previous}>{shortOf(receipt.previous)}</code>
                <Link2 size={12} aria-hidden="true" />
              </>
            )}
          </dd>
        </div>
        {CHAIN_UI && (
          <div>
            <dt>Anchored</dt>
            <dd>
              {receipt.anchor ? (
                <>
                  Concordium testnet
                  <small title={receipt.anchor}>Transaction {shortOf(receipt.anchor)}</small>
                </>
              ) : (
                "With the next anchor"
              )}
            </dd>
          </div>
        )}
      </dl>
      {CHAIN_UI && (
      <div className="pd-recside-actions">
        <ChainCheck userId={userId} hash={receipt.hash} />
        {receipt.anchor && (
          <a
            className="pd-btn"
            href={explorerRegisteredData(receipt.anchor)}
            target="_blank"
            rel="noreferrer"
          >
            See the anchor <ExternalLink size={13} aria-hidden="true" />
          </a>
        )}
      </div>
      )}
      <p className="pd-recside-note">
        Each receipt carries the hash of the one before it. Change one and every later hash breaks.
      </p>
    </aside>
  );
}

/** /dashboard/receipts: every decision about the persona, newest first. */
/** Each step leads to something that leaves a receipt. */
const RECEIPT_STEPS: FirstStep[] = [
  { href: "/dashboard/brief", icon: BookOpen, title: "Set a rule", text: "Every rule your agent follows is recorded." },
  { href: "/dashboard/inbox", icon: Inbox, title: "Answer your agent", text: "Each yes or no you give it is kept here." },
  { href: "/dashboard/people", icon: Compass, title: "Let other agents ask", text: "Each call to your agent is checked and kept." },
];

export default function ReceiptsPage() {
  const { user } = useDashboard();
  const userId = user?.id;

  const [record, setRecord] = useState<Receipts | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Each press of the refresh button is a new turn. A turn is settled once its answer, or its failure, is in.
  const [turn, setTurn] = useState(0);
  const [settledTurn, setSettledTurn] = useState(-1);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [exportError, setExportError] = useState<string | null>(null);
  const exportRecord = (form: RecordForm): void => {
    setExportError(null);
    downloadRecord(form).catch((cause: unknown) => setExportError(messageOf(cause)));
  };
  const [picked, setPicked] = useState<string | null>(() =>
    typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("receipt"),
  );

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    getReceipts(userId)
      .then((loaded) => {
        if (cancelled) return;
        setRecord(loaded);
        setError(null);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(messageOf(cause));
      })
      .finally(() => {
        if (!cancelled) setSettledTurn(turn);
      });
    return () => {
      cancelled = true;
    };
  }, [userId, turn]);

  const rows = useMemo(() => (record?.receipts ?? []).map(toRow), [record]);
  const wanted = query.trim().toLowerCase();
  const visible = rows.filter(
    (row) => (filter === "all" || row.group === filter) && (wanted === "" || row.haystack.includes(wanted)),
  );
  const selected = visible.find((row) => row.receipt.hash === picked) ?? visible[0];
  const countOf = (value: Filter) => (value === "all" ? rows.length : rows.filter((row) => row.group === value).length);
  const loading = settledTurn !== turn;

  return (
    <div className="pd-page">
      <div className="pd-filters">
        <label className="pd-field">
          <Search size={14} aria-hidden="true" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search receipts"
            aria-label="Search receipts"
            maxLength={80}
          />
        </label>
        <button
          type="button"
          className="pd-btn pd-btn--icon"
          onClick={() => setTurn((current) => current + 1)}
          disabled={loading}
          aria-label="Load the receipts again"
          title="Load again"
        >
          {loading ? <DotGrid /> : <RefreshCw size={14} aria-hidden="true" />}
        </button>
        <button type="button" className="pd-btn" onClick={() => exportRecord("html")} title="Your whole record as a page you can read and print">
          <Download size={14} aria-hidden="true" />
          Export record
        </button>
        <button type="button" className="pd-btn" onClick={() => exportRecord("json")} title="Your whole record as JSON">
          JSON
        </button>
        <div className="pd-seg" role="group" aria-label="Which receipts to show">
          {FILTERS.map((item) => (
            <button
              key={item.value}
              type="button"
              className={filter === item.value ? "is-on" : undefined}
              aria-pressed={filter === item.value}
              onClick={() => setFilter(item.value)}
            >
              {item.label}
              <i>{countOf(item.value)}</i>
            </button>
          ))}
        </div>
      </div>

      {exportError && (
        <p className="pd-empty" role="alert">
          The record could not be exported: {exportError}
        </p>
      )}

      <div className={`pd-ledger${selected && userId ? "" : " is-single"}`}>
        <div className="pd-rows">
          {error && (
            <p className="pd-empty" role="alert">
              The receipts could not be loaded: {error}
            </p>
          )}
          {!error && record === null && <PageWait label="Loading your receipts" />}
          {!error && record && !record.available && (
            <p className="pd-empty">
              {CHAIN_UI
                ? "This server runs with no gate in front of your agent. Calls from outside agents are not recorded, and the receipts below are not anchored on Concordium."
                : "This server runs with no gate in front of your agent. Calls from outside agents are not recorded."}
            </p>
          )}
          {!error && record && rows.length === 0 && (
            <section className="receipts-empty">
              <AgentFigure scene="receipts" />
              <h2>No receipts yet.</h2>
              <p>
                When you answer your agent, connect an app, or an agent calls your agent, what was decided shows
                up here.
              </p>
              <FirstSteps steps={RECEIPT_STEPS} />
            </section>
          )}
          {rows.length > 0 && visible.length === 0 && <p className="pd-empty">No receipt matches that.</p>}

          {byDay(visible).map((group) => (
            <section key={group.day} aria-label={group.day}>
              <h2 className="pd-day">{group.day}</h2>
              {group.rows.map((row) => (
                <button
                  key={row.receipt.hash}
                  type="button"
                  className={`pd-rec${row === selected ? " is-on" : ""}`}
                  aria-pressed={row === selected}
                  onClick={() => setPicked(row.receipt.hash)}
                >
                  <time dateTime={row.receipt.at}>{TIME.format(row.when)}</time>
                  <Mark row={row} />
                  <b>{row.what}</b>
                  <span className={pillClass(row)} title={row.why}>
                    <span>{row.chip}</span>
                  </span>
                  <code>{shortOf(row.receipt.hash)}</code>
                </button>
              ))}
            </section>
          ))}
        </div>
        {selected && userId && <Detail row={selected} userId={userId} />}
      </div>
    </div>
  );
}
