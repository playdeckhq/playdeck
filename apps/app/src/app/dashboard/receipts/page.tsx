"use client";

import { useEffect, useMemo, useState } from "react";
import Image from "next/image";
import { Check, Coins, ExternalLink, Link2, RefreshCw, Search, ShieldCheck, ShieldX, X } from "lucide-react";

import { useDashboard } from "@/contexts/DashboardContext";
import { messageOf } from "@/lib/concordium";
import {
  checkReceipt,
  FIRST_RECEIPT,
  getReceipts,
  PAYMENT_REQUIRED,
  shortOf,
  verdictOf,
  wordsFor,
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

// Where anyone can look a transaction up. Only the network the app runs on is listed.
const EXPLORER = "https://testnet.ccdscan.io";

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
  group: ReceiptGroup;
  when: Date;
  haystack: string;
}

function toRow(receipt: Receipt): Row {
  const words = wordsFor(receipt);
  const agent = receipt.kind === "call" ? receipt.agent : null;
  const haystack = [words.what, words.why, receipt.hash, agent?.badge, agent?.owner_account]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return { receipt, ...words, when: new Date(receipt.at), haystack };
}

// The apps a receipt can name, which are the ones with a logo in /public/apps.
const APP_LOGOS = new Set(["calendar", "drive", "github", "gmail", "linkedin", "notion", "telegram", "x"]);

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
      <span className="pd-rec-ico">
        <Coins size={14} />
      </span>
    );
  }
  if (receipt.kind === "call") {
    return (
      <span className="pd-rec-ico">
        <ShieldCheck size={14} />
      </span>
    );
  }
  if (receipt.payment) {
    return (
      <span className="pd-rec-ico">
        <Coins size={14} />
      </span>
    );
  }
  return <span className="pd-rec-ico">{receipt.outcome === "done" ? <Check size={14} /> : <X size={14} />}</span>;
}

/** The colour of the pill that says who decided: green for the owner's yes, red for a refusal, grey otherwise. */
function pillClass(row: Row): string {
  if (row.group === "refused") return "pd-pill pd-pill--stop";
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
  return (
    // Keyed by the receipt, so picking another one fades its details in.
    <aside className="pd-recside" key={receipt.hash} aria-label="The selected receipt">
      <p className="pd-recside-top">
        Receipt<code title={receipt.hash}>{shortOf(receipt.hash)}</code>
      </p>
      <h2 className="pd-h">{row.what}</h2>
      <dl className="pd-kv">
        <div>
          <dt>Decided by</dt>
          <dd>{row.why}</dd>
        </div>
        <div>
          <dt>When</dt>
          <dd>{MOMENT.format(row.when)}</dd>
        </div>
        {receipt.kind === "call" && receipt.agent && (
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
        {receipt.kind !== "call" && receipt.payment && (
          <div>
            <dt>Paid in</dt>
            <dd>
              <a href={`${EXPLORER}/?dcount=1&dentity=transaction&dhash=${receipt.payment}`} target="_blank" rel="noreferrer">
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
        <div>
          <dt>Anchored</dt>
          <dd>
            {receipt.anchor ? (
              <>
                Concordium testnet
                <small title={receipt.anchor}>Transaction {shortOf(receipt.anchor)}</small>
              </>
            ) : (
              "With the next hourly anchor"
            )}
          </dd>
        </div>
      </dl>
      <div className="pd-recside-actions">
        <ChainCheck userId={userId} hash={receipt.hash} />
        {receipt.anchor && (
          <a
            className="pd-btn"
            href={`${EXPLORER}/?dcount=1&dentity=transaction&dhash=${receipt.anchor}`}
            target="_blank"
            rel="noreferrer"
          >
            See the anchor <ExternalLink size={13} aria-hidden="true" />
          </a>
        )}
      </div>
      <p className="pd-recside-note">
        Each receipt carries the hash of the one before it. Change one and every later hash breaks.
      </p>
    </aside>
  );
}

/** /dashboard/receipts: every decision about the persona, newest first. */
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
  const [picked, setPicked] = useState<string | null>(null);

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
          <RefreshCw size={14} className={loading ? "pd-spin" : undefined} aria-hidden="true" />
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

      <div className="pd-ledger">
        <div className="pd-rows">
          {error && (
            <p className="pd-empty" role="alert">
              The receipts could not be loaded: {error}
            </p>
          )}
          {!error && record === null && <p className="pd-empty">Loading…</p>}
          {!error && record && !record.available && (
            <p className="pd-empty">
              This server runs with no gate in front of your persona. Calls from other agents are not recorded, and the
              receipts below are not anchored on Concordium.
            </p>
          )}
          {!error && record && rows.length === 0 && (
            <p className="pd-empty">
              No receipts yet. When you answer your persona, connect an app, or an agent calls your persona, what was
              decided shows up here.
            </p>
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
                  <span className={pillClass(row)}>{row.why}</span>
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
