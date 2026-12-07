"use client";

import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { CircleCheck, CircleMinus, CircleX, Clock, ExternalLink } from "@/components/ui/icons";

import { explorerTransaction } from "@/lib/explorer";
import { checkReceiptAnchor, receiptHashOf, type AnchorAnswer, type Unavailable } from "@/lib/receipt-anchor";
import styles from "./receipt.module.css";

/** A transaction hash cut to its ends, as /proof writes one. Written here so this public page loads no signed-in code. */
const shortHash = (hash: string) => `${hash.slice(0, 8)}…${hash.slice(-4)}`;

const NOT_CHECKED: Record<Unavailable, string> = {
  record: "the gate could not read its record.",
  chain: "the gate could not reach Concordium.",
  gate: "the gate did not answer.",
};

function pillOf(answer: AnchorAnswer | null): { tone: string; icon: ReactNode; label: string } {
  if (answer === null) return { tone: "prf-pill--idle", icon: null, label: "Checking" };
  switch (answer.kind) {
    case "anchored":
      return { tone: "prf-pill--pass", icon: <CircleCheck size={14} strokeWidth={2} aria-hidden />, label: "Anchored" };
    case "broken":
      return { tone: "prf-pill--fail", icon: <CircleX size={14} strokeWidth={2} aria-hidden />, label: "Does not hold" };
    case "pending":
      return { tone: "", icon: <Clock size={14} strokeWidth={2} aria-hidden />, label: "Not anchored yet" };
    case "not-found":
      return { tone: "", icon: <CircleMinus size={14} strokeWidth={2} aria-hidden />, label: "Not found" };
    case "busy":
    case "unavailable":
      return { tone: "", icon: <CircleMinus size={14} strokeWidth={2} aria-hidden />, label: "Not checked" };
  }
}

function sentenceOf(answer: AnchorAnswer | null): string {
  if (answer === null) return "Asking Playdeck's gate…";
  switch (answer.kind) {
    case "anchored":
      return "An anchor on Concordium covers this receipt. The gate's record still leads to the anchored hash, and the anchor transaction carries exactly that hash.";
    case "broken":
      return [
        answer.inRecord ? null : "An anchor was written after this receipt, but the gate's record no longer leads to the hash that was anchored.",
        answer.onChain ? null : "The anchor transaction on Concordium does not carry the hash the gate says it anchored.",
      ]
        .filter((part): part is string => part !== null)
        .join(" ");
    case "pending":
      return "The gate's record holds this receipt, but no anchor on Concordium covers it yet.";
    case "not-found":
      return "The gate's record holds no receipt with this hash. Check that the whole hash was copied.";
    case "busy":
      return "Could not be checked just now: too many checks from your address. Try again in a minute.";
    case "unavailable":
      return `Could not be checked just now: ${NOT_CHECKED[answer.reason]}`;
  }
}

function utcOf(at: Date): string {
  const when = at.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
  return `${when} UTC`;
}

function AnchorLines({ transaction, at }: { transaction: string | null; at: Date | null }) {
  return (
    <>
      <li className="prf-line">
        <div className="prf-line-head">
          <span className="prf-line-name">Anchor transaction</span>
        </div>
        <p className="prf-evidence">
          {transaction ? (
            <a className="prf-link" href={explorerTransaction(transaction)} target="_blank" rel="noreferrer">
              <code>{shortHash(transaction)}</code>
              <ExternalLink size={13} strokeWidth={2} aria-hidden />
            </a>
          ) : (
            "The gate named no transaction that can be linked."
          )}
        </p>
      </li>
      <li className="prf-line">
        <div className="prf-line-head">
          <span className="prf-line-name">Anchored at</span>
        </div>
        <p className="prf-evidence">{at ? utcOf(at) : "The gate gave no time for the anchor."}</p>
      </li>
    </>
  );
}

/** Asks the gate about one receipt when the page opens, and again on "Check again". */
export function ReceiptCheck({ hash }: { hash: string }) {
  const [answer, setAnswer] = useState<AnchorAnswer | null>(null);
  // Counts the checks asked for, so "Check again" runs the effect once more.
  const [checks, setChecks] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    checkReceiptAnchor(hash, controller.signal).then(
      (next) => {
        if (!controller.signal.aborted) setAnswer(next);
      },
      (error: unknown) => {
        // Only a stopped request rejects: the page closed or moved to another hash, and there is nothing to show.
        if (controller.signal.aborted) return;
        console.error("receipt check: an unexpected failure", error);
        setAnswer({ kind: "unavailable", reason: "gate" });
      },
    );
    return () => controller.abort();
  }, [hash, checks]);

  function checkAgain() {
    setAnswer(null);
    setChecks((count) => count + 1);
  }

  const pill = pillOf(answer);

  return (
    <section className="prf-section" aria-labelledby="rcpt-answer-title">
      <h2 className="prf-h2" id="rcpt-answer-title">What the gate says</h2>
      <ul className="prf-lines" aria-live="polite" aria-busy={answer === null}>
        <li className="prf-line">
          <div className="prf-line-head">
            <span className="prf-line-name">Receipt</span>
            <span className={`prf-pill ${pill.tone}`}>
              {pill.icon}
              {pill.label}
            </span>
          </div>
          <p className={`prf-evidence ${styles.hash}`}>{hash}</p>
          <p className="prf-evidence">{sentenceOf(answer)}</p>
        </li>
        {(answer?.kind === "anchored" || answer?.kind === "broken") && <AnchorLines transaction={answer.transaction} at={answer.at} />}
      </ul>
      <p className="prf-note">Answered by Playdeck&apos;s gate, asked straight from your browser with no cookie and no sign-in.</p>
      <button type="button" className={`card-btn ${styles.again}`} onClick={checkAgain} disabled={answer === null}>
        {answer === null ? "Checking" : "Check again"}
      </button>
    </section>
  );
}

/** A field to paste a receipt's hash into. Nothing is asked until the hash is whole; then the page for it opens. */
export function HashForm({ current }: { current: string | null }) {
  const router = useRouter();
  const [typed, setTyped] = useState("");
  const [invalid, setInvalid] = useState(false);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const hash = receiptHashOf(typed);
    if (hash === null) {
      setInvalid(true);
      return;
    }
    router.push(`/receipt/${hash}`);
  }

  return (
    <section className="prf-section" aria-labelledby="rcpt-form-title">
      <h2 className="prf-h2" id="rcpt-form-title">{current ? "Check another receipt" : "Check a receipt"}</h2>
      <form className={styles.form} onSubmit={submit} noValidate>
        <label className="sr-only" htmlFor="rcpt-hash">
          Receipt hash
        </label>
        <input
          id="rcpt-hash"
          className={styles.field}
          value={typed}
          onChange={(event) => {
            setTyped(event.target.value);
            setInvalid(false);
          }}
          placeholder="The receipt's hash: 64 characters, 0 to 9 and a to f"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          aria-invalid={invalid}
          aria-describedby={invalid ? "rcpt-hash-problem" : undefined}
        />
        <button type="submit" className="card-btn card-btn--main">
          Check
        </button>
      </form>
      {invalid && (
        <p className={styles.problem} id="rcpt-hash-problem" role="alert">
          That is not a receipt hash. A receipt hash is 64 characters, each 0 to 9 or a to f.
        </p>
      )}
    </section>
  );
}
