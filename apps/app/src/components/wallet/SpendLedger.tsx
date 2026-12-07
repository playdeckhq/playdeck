"use client";

import Link from "next/link";
import { CircleDashed, ExternalLink, Fingerprint } from "@/components/ui/icons";

import { UNITS, ZERO, accountLink, ccdOf, moneyOf, shortHash, transactionLink, unitOf, type Passkey, type Spend, type SpendStatus, type Unit } from "@/lib/budgets";

const TIME = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
const DAY = new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long" });
const MOMENT = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });

const STATUS: Record<SpendStatus, { words: string; tone: "ok" | "wait" | "stop" | "plain" }> = {
  pending: { words: "Needs you", tone: "wait" },
  approved: { words: "Approved", tone: "wait" },
  paying: { words: "Paying", tone: "wait" },
  paid: { words: "Paid", tone: "ok" },
  declined: { words: "Declined", tone: "plain" },
  refused: { words: "Refused by budget", tone: "stop" },
  expired: { words: "Expired", tone: "plain" },
  failed: { words: "Failed", tone: "stop" },
};

function pill(status: SpendStatus): string {
  const tone = STATUS[status].tone;
  return tone === "plain" ? "pd-pill" : `pd-pill pd-pill--${tone}`;
}

function dayOf(when: Date, now: Date): string {
  const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(when).setHours(0, 0, 0, 0)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return DAY.format(when);
}

function byDay(spends: Spend[]): { day: string; spends: Spend[] }[] {
  const now = new Date();
  const groups: { day: string; spends: Spend[] }[] = [];
  for (const spend of spends) {
    const day = dayOf(new Date(spend.created_at), now);
    const last = groups[groups.length - 1];
    if (last && last.day === day) last.spends.push(spend);
    else groups.push({ day, spends: [spend] });
  }
  return groups;
}

/** Paid this week, added in bigint, per unit: CCD and EUDemo are never added together. */
function paidThisWeek(spends: Spend[], unit: Unit): bigint {
  const since = Date.now() - 7 * 86_400_000;
  return spends
    .filter((spend) => spend.status === "paid" && unitOf(spend.asset) === unit && new Date(spend.created_at).getTime() >= since)
    .reduce((sum, spend) => sum + BigInt(spend.amount_micro_ccd), ZERO);
}

/** "0.02 CCD and 0.5 EUDemo": each unit paid in, or "0 CCD" when nothing was. */
function weekTotal(spends: Spend[]): string {
  const totals = UNITS.map((unit) => ({ unit, paid: paidThisWeek(spends, unit) })).filter((total) => total.paid > ZERO);
  return totals.length === 0 ? moneyOf(ZERO, "CCD") : totals.map((total) => moneyOf(total.paid, total.unit)).join(" and ");
}

interface Props {
  spends: Spend[];
  passkeys: Passkey[];
  picked: string | null;
  onPick: (spendId: string) => void;
  onReview: (spendId: string) => void;
}

/** Every spend the persona asked for, newest first, with the one picked shown in full beside the list. */
export default function SpendLedger({ spends, passkeys, picked, onPick, onReview }: Props) {
  const selected = spends.find((spend) => spend.id === picked) ?? spends[0];
  return (
    <section className="wal-ledger" aria-labelledby="wal-ledger-title">
      <header className="wal-ledger-head">
        <h2 className="pd-h" id="wal-ledger-title">
          Spends
        </h2>
        <span className="wal-ledger-total">Paid this week: {weekTotal(spends)}</span>
      </header>
      <div className="wal-ledger-body">
        <div className="wal-rows">
          {spends.length === 0 && (
            <p className="pd-empty">
              No spends yet. When your agent wants to buy an answer from a paid agent, it asks here first with the exact price.
            </p>
          )}
          {byDay(spends).map((group) => (
            <section key={group.day} aria-label={group.day}>
              <h3 className="pd-day">{group.day}</h3>
              {group.spends.map((spend) => (
                <button
                  key={spend.id}
                  type="button"
                  className={`wal-row${spend === selected ? " is-on" : ""}`}
                  aria-pressed={spend === selected}
                  onClick={() => onPick(spend.id)}
                >
                  <time dateTime={spend.created_at}>{TIME.format(new Date(spend.created_at))}</time>
                  <b className="wal-row-amount">{moneyOf(spend.amount_micro_ccd, spend.asset)}</b>
                  <span className="wal-row-what">
                    {spend.host}
                    <small>{spend.request.task ?? "No budget"}</small>
                  </span>
                  <span className={pill(spend.status)}>{STATUS[spend.status].words}</span>
                  <span className="wal-row-tap" title={spend.passkey_id ? "Tapped" : "Inside the no-tap limit"}>
                    {spend.passkey_id ? <Fingerprint size={14} aria-label="Tapped" /> : spend.status === "paid" ? <CircleDashed size={14} aria-label="Inside the no-tap limit" /> : null}
                  </span>
                </button>
              ))}
            </section>
          ))}
        </div>
        {selected && <Detail spend={selected} passkeys={passkeys} onReview={onReview} />}
      </div>
    </section>
  );
}

function Detail({ spend, passkeys, onReview }: { spend: Spend; passkeys: Passkey[]; onReview: (spendId: string) => void }) {
  const passkey = passkeys.find((key) => key.credential_id === spend.passkey_id);
  return (
    <aside className="wal-detail" aria-label="The spend in full">
      <p className="wal-detail-amount">
        {ccdOf(spend.amount_micro_ccd)} <span>{unitOf(spend.asset)}</span>
      </p>
      <span className={pill(spend.status)}>{STATUS[spend.status].words}</span>
      <dl className="pd-kv wal-detail-kv">
        <div>
          <dt>To</dt>
          <dd>
            <a href={accountLink(spend.payee)} target="_blank" rel="noreferrer">
              <code title={spend.payee}>{shortHash(spend.payee)}</code>
            </a>
          </dd>
        </div>
        <div>
          <dt>For</dt>
          <dd title={spend.url}>{spend.host}</dd>
        </div>
        <div>
          <dt>Budget</dt>
          <dd>{spend.request.task ?? "None fitted"}</dd>
        </div>
        {spend.approved_at && (
          <div>
            <dt>Approved</dt>
            <dd>
              {passkey ? `With ${passkey.label}` : spend.passkey_id ? "With a passkey" : "Inside the no-tap limit"}, {MOMENT.format(new Date(spend.approved_at))}
            </dd>
          </div>
        )}
        {spend.payer && (
          <div>
            <dt>From</dt>
            <dd>
              <a href={accountLink(spend.payer)} target="_blank" rel="noreferrer">
                <code title={spend.payer}>{shortHash(spend.payer)}</code>
              </a>
            </dd>
          </div>
        )}
        {spend.tx_hash && (
          <div>
            <dt>Transaction</dt>
            <dd>
              <a href={transactionLink(spend.tx_hash)} target="_blank" rel="noreferrer">
                <code title={spend.tx_hash}>{shortHash(spend.tx_hash)}</code> <ExternalLink size={11} aria-hidden="true" />
              </a>
            </dd>
          </div>
        )}
        {spend.receipt_hash && (
          <div>
            <dt>Receipt</dt>
            <dd>
              <Link href={`/dashboard/receipts?receipt=${spend.receipt_hash}`}>
                <code title={spend.receipt_hash}>{shortHash(spend.receipt_hash)}</code>
              </Link>
              {spend.tx_hash && <small>Also in the transfer&apos;s memo on chain</small>}
            </dd>
          </div>
        )}
        <div>
          <dt>Signed terms</dt>
          <dd>
            <code title={spend.hash}>{shortHash(spend.hash)}</code>
          </dd>
        </div>
        {spend.error && (
          <div>
            <dt>Why</dt>
            <dd>{spend.error}</dd>
          </div>
        )}
      </dl>
      {spend.status === "pending" && (
        <button type="button" className="pd-btn pd-btn--primary" onClick={() => onReview(spend.id)}>
          Review and approve
        </button>
      )}
    </aside>
  );
}
