"use client";

import { useState, type CSSProperties, type ReactNode } from "react";
import {
  BadgeCheck,
  CircleCheck,
  CircleMinus,
  CircleX,
  ExternalLink,
  FileJson,
  Globe,
  IdCard,
  ReceiptText,
  Server,
  Vault,
  type IconComponent,
} from "@/components/ui/icons";
import { DotGrid } from "@/components/ui/DotGrid";
import {
  checkCardInBrowser,
  fetchVerification,
  hostOf,
  linkHref,
  type BrowserCardCheck,
  type CheckId,
  type CheckLink,
  type CheckStatus,
  type Verification,
  type VerifyCheck,
} from "@/lib/verify";
import { CHAIN_UI } from "@/lib/chainUi";
import { TEST_IDENTITY_NOTE } from "@/lib/owner-words";
import styles from "./verify.module.css";

// What is checked, in the order the server answers, so the list is there before the first run.
const PLANNED: { id: CheckId; name: string }[] = [
  { id: "vault", name: "Sealed vault" },
  { id: "receipts", name: "Receipts anchored on Concordium" },
  { id: "owner", name: "Verified owner on Concordium" },
  { id: "card", name: "Signed Agent Card" },
  { id: "registration", name: "ERC-8004 registration file" },
];

// The receipts check reads the anchoring transaction back from Concordium, and the owner and registration checks are
// Concordium's own, so while the chain screens are off only the vault and the card are shown. The server still runs all five.
const CHAIN_CHECKS: ReadonlySet<CheckId> = new Set<CheckId>(["receipts", "owner", "registration"]);
const isShown = (check: { id: CheckId }) => CHAIN_UI || !CHAIN_CHECKS.has(check.id);

const ICONS: Record<CheckId, IconComponent> = {
  vault: Vault,
  receipts: ReceiptText,
  owner: BadgeCheck,
  card: IdCard,
  registration: FileJson,
};

// Said beside a passed owner check, where the claim is made: a pass proves an account, and what stands behind an
// account differs between the two networks. /proof says the same under "What this proves".
const OWNER_PROOF_NOTE = `What this proves: one Concordium account owns this agent and can switch it off. ${TEST_IDENTITY_NOTE} On the main network every account comes from an identity that an identity provider checked.`;

const STATUS_LABEL: Record<CheckStatus, string> = {
  pass: "Passed",
  fail: "Failed",
  unavailable: "Not available",
};

/** Where one check stands: not run yet, waiting on its result, or the result itself. */
type SlotState = "idle" | "checking" | CheckStatus;

interface Row {
  id: CheckId;
  name: string;
  status: CheckStatus;
  evidence: string;
  note: string | null;
  inBrowser: boolean;
  link: CheckLink | null;
}

/** One check in list order. `row` is null until its result is in. */
interface Slot {
  id: CheckId;
  name: string;
  row: Row | null;
}

interface Run {
  verification: Verification;
  browser: BrowserCardCheck;
}

export function VerifyClient({ userId, children }: { userId: string; children: ReactNode }) {
  // The server's checks and the browser's card check land one after the other, and each is shown as it lands.
  const [verification, setVerification] = useState<Verification | null>(null);
  const [browser, setBrowser] = useState<BrowserCardCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function verify() {
    setChecking(true);
    setError(null);
    setVerification(null);
    setBrowser(null);
    try {
      const result = await fetchVerification(userId);
      setVerification(result);
      setBrowser(await checkCardInBrowser(result.card_url, userId));
    } catch (err) {
      console.error("verify: the checks did not run", err);
      setError(err instanceof Error ? err.message : "The checks did not run. Try again.");
    } finally {
      setChecking(false);
    }
  }

  const slots = toSlots(verification, browser);
  const states = slots.map((slot) => slotState(slot, checking));
  const rows = verification && browser ? slots.flatMap((slot) => (slot.row ? [slot.row] : [])) : null;
  const summary = checking ? "Running the checks." : rows ? summarize(rows) : "Not checked yet";

  return (
    <>
      <section className={styles.head}>
        {children}
        <div className={styles.result}>
          <p className={styles.summary} aria-live="polite">
            {summary}
          </p>
          <SegmentBar slots={slots} states={states} />
          <button type="button" className={styles.run} onClick={verify} disabled={checking}>
            {checking && <DotGrid />}
            {checking ? "Checking" : verification ? "Verify again" : "Verify"}
          </button>
          {error && (
            <p className={styles.error} role="alert">
              {error}
            </p>
          )}
          {verification ? (
            <p className={styles.stamp}>
              Checked at {new Date(verification.checked_at).toLocaleTimeString()}. Our server keeps its results for a
              minute; the card check runs in your browser when it can.
            </p>
          ) : (
            <p className={styles.stamp}>Most results link to where you can check them again.</p>
          )}
        </div>
      </section>

      <section className={styles.checks} aria-label="Checks">
        <ul aria-busy={checking}>
          {slots.map((slot, index) => (
            <CheckRow key={slot.id} slot={slot} state={states[index]} />
          ))}
        </ul>
      </section>
    </>
  );
}

/** One segment per check, in list order. The rows below say the same in words, so the bar is hidden from readers. */
function SegmentBar({ slots, states }: { slots: Slot[]; states: SlotState[] }) {
  return (
    <div className={styles.bar} aria-hidden>
      {slots.map((slot, index) => {
        // The position staggers the fill, so results that land together still fill the bar left to right.
        const position: CSSProperties & { "--i": number } = { "--i": index };
        return (
          <span
            key={slot.id}
            className={styles.seg}
            data-state={states[index]}
            style={position}
            title={`${slot.name}: ${stateLabel(states[index])}`}
          >
            <span className={styles.fill} />
          </span>
        );
      })}
    </div>
  );
}

function CheckRow({ slot, state }: { slot: Slot; state: SlotState }) {
  const Icon = ICONS[slot.id];
  const { row } = slot;
  return (
    <li className={styles.check} data-state={state}>
      <span className={styles.tile} aria-hidden>
        <Icon size={19} strokeWidth={1.9} />
      </span>
      <h2 className={styles.title}>{row?.name ?? slot.name}</h2>
      <span className={styles.pill} data-state={state}>
        <StateIcon state={state} />
        {stateLabel(state)}
      </span>
      {row && (
        <>
          <div className={styles.body}>
            <p className={styles.detail}>{row.evidence}</p>
            {row.note && <p className={styles.note}>{row.note}</p>}
          </div>
          <div className={styles.foot}>
            <span className={styles.by}>
              {row.inBrowser ? <Globe size={14} strokeWidth={2} aria-hidden /> : <Server size={14} strokeWidth={2} aria-hidden />}
              {row.inBrowser ? "Checked in your browser" : "Checked by our server"}
            </span>
            {row.link && (
              <a className={styles.link} href={linkHref(row.link)} target="_blank" rel="noreferrer">
                {row.link.label}
                <ExternalLink size={13} strokeWidth={2} aria-hidden />
              </a>
            )}
          </div>
        </>
      )}
    </li>
  );
}

function StateIcon({ state }: { state: SlotState }) {
  if (state === "idle") return null;
  if (state === "checking") return <DotGrid />;
  if (state === "pass") return <CircleCheck size={14} strokeWidth={2} aria-hidden />;
  if (state === "fail") return <CircleX size={14} strokeWidth={2} aria-hidden />;
  return <CircleMinus size={14} strokeWidth={2} aria-hidden />;
}

function stateLabel(state: SlotState): string {
  if (state === "idle") return "Not checked yet";
  if (state === "checking") return "Checking";
  return STATUS_LABEL[state];
}

function slotState(slot: Slot, checking: boolean): SlotState {
  if (slot.row) return slot.row.status;
  return checking ? "checking" : "idle";
}

/**
 * The planned list until the server answers, then the server's checks. The card's row waits for the browser's own
 * check, so it never shows a result the browser is about to replace.
 */
function toSlots(verification: Verification | null, browser: BrowserCardCheck | null): Slot[] {
  if (!verification) return PLANNED.filter(isShown).map((check) => ({ ...check, row: null }));
  return verification.checks.filter(isShown).map((check) => {
    if (check.id !== "card") return { id: check.id, name: check.name, row: toRow(check) };
    return { id: check.id, name: check.name, row: browser ? withBrowserResult(toRow(check), { verification, browser }) : null };
  });
}

function toRow(check: VerifyCheck): Row {
  return {
    id: check.id,
    name: check.name,
    status: check.status,
    evidence: check.evidence,
    note: check.id === "owner" && check.status === "pass" ? OWNER_PROOF_NOTE : null,
    inBrowser: false,
    link: check.link,
  };
}

/** The card row shows the browser's own result when it has one, and our server's otherwise. */
function withBrowserResult(row: Row, { verification, browser }: Run): Row {
  const cardHost = hostOf(verification.card_url);
  switch (browser.outcome) {
    case "verified": {
      const notes = [
        browser.cardFrom !== cardHost || browser.keyFrom !== cardHost
          ? "Your browser read this through Playdeck's API, because the agent's public address did not answer."
          : null,
        row.status !== "pass" ? `Our server got a different result: ${row.evidence}` : null,
      ].filter((note): note is string => note !== null);
      return {
        ...row,
        status: "pass",
        evidence: `The A2A v1.0 signature holds over the card, checked with the agent's published key ${shortKey(browser.key)}.`,
        note: notes.join(" ") || null,
        inBrowser: true,
      };
    }
    case "invalid":
      return {
        ...row,
        status: "fail",
        evidence: browser.reason,
        note: row.status === "pass" ? "Our server found the card valid. The copy your browser received did not match." : null,
        inBrowser: true,
      };
    case "unsupported":
      return { ...row, note: "This browser cannot check Ed25519 signatures, so this is our server's result." };
    case "unreachable":
      return { ...row, note: `${browser.reason}. This is our server's result.` };
  }
}

function shortKey(key: string): string {
  const raw = key.replace(/^ed25519:/, "");
  return raw.length > 16 ? `${raw.slice(0, 10)}…${raw.slice(-4)}` : raw;
}

function summarize(rows: Row[]): string {
  const count = (status: CheckStatus) => rows.filter((row) => row.status === status).length;
  const passed = count("pass");
  const failed = count("fail");
  const unavailable = count("unavailable");
  if (passed === rows.length) return `All ${rows.length} checks passed.`;
  const parts = [`${passed} of ${rows.length} checks passed.`];
  if (failed > 0) parts.push(failed === 1 ? "1 failed." : `${failed} failed.`);
  if (unavailable > 0) parts.push(unavailable === 1 ? "1 is not available right now." : `${unavailable} are not available right now.`);
  return parts.join(" ");
}
