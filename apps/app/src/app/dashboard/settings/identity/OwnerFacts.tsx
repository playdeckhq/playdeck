"use client";

import { ExternalLink } from "@/components/ui/icons";
import { useCallback, useEffect, useState } from "react";

import { Button } from "@/components/ui";
import { transactionLink } from "@/lib/budgets";
import { connectWallet, messageOf, WalletRejected, type SentStep } from "@/lib/concordium";
import {
  buildOwnerProofPin,
  finishOwnerProof,
  listOwnerProofs,
  openProofWallet,
  OWNER_FACT_TEXT,
  ownerProofAddress,
  proveInWallet,
  recordOwnerProofPin,
  startOwnerProof,
  type OwnerFact,
  type OwnerProof,
} from "@/lib/owner-proof";
import { SentFee } from "./SentFee";

interface OwnerFactsProps {
  userId: string;
  /** The account that owns the persona on Concordium. Only its identity can prove for this persona. */
  ownerAccount: string;
}

type Stage = "idle" | "wallet" | "anchoring" | "proving" | "checking" | "pin-wallet" | "pin-signing" | "pin-finalizing";

const STAGE_TEXT: Partial<Record<Stage, string>> = {
  wallet: "Waiting for your Concordium wallet…",
  anchoring: "Writing the request on Concordium, so anyone can see what was asked…",
  proving: "Approve the proof in your wallet. It shows that each fact holds, not the details behind it.",
  checking: "Checking the proof against Concordium and writing the record on chain…",
  "pin-wallet": "Waiting for your Concordium wallet…",
  "pin-signing": "Approve the call in your wallet. It writes the proof's reference on your agent's registry entry.",
  "pin-finalizing": "Signed. Waiting for the chain to make it final…",
};

const FACTS = Object.keys(OWNER_FACT_TEXT) as OwnerFact[];

const day = (iso: string | null) =>
  iso === null ? "" : new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

function TransactionLink({ hash, children }: { hash: string; children: string }) {
  return (
    <a className="identity-link" href={transactionLink(hash)} target="_blank" rel="noreferrer">
      {children} <ExternalLink size={13} strokeWidth={1.75} />
    </a>
  );
}

/**
 * Prove a fact about yourself, for your persona to carry. The owner chooses the facts, the wallet makes a
 * zero-knowledge proof, and the result is anchored on Concordium for anyone to check. No detail is shown or kept.
 */
export function OwnerFacts({ userId, ownerAccount }: OwnerFactsProps) {
  const [proofs, setProofs] = useState<OwnerProof[]>([]);
  const [chosen, setChosen] = useState<OwnerFact[]>(["adult"]);
  const [stage, setStage] = useState<Stage>("idle");
  const [problem, setProblem] = useState<string | null>(null);
  const [pinSent, setPinSent] = useState<SentStep | null>(null);
  // The proof whose pin went final on chain in this visit, by id. Its button stays gone even when the record of the
  // pin could not be written, so the same pin is never offered twice.
  const [pinnedHere, setPinnedHere] = useState<{ proofId: string; hash: string } | null>(null);
  const [listFailed, setListFailed] = useState(false);

  const reload = useCallback(
    () =>
      listOwnerProofs(userId).then((listed) => {
        setProofs(listed.filter((proof) => proof.status === "proved"));
        setListFailed(false);
      }),
    [userId],
  );

  /** Reads the proofs again, and says so when they cannot be read. `after` says what already went through. */
  const reloadOrSay = useCallback(
    (after: string | null) =>
      reload().catch((cause: unknown) => {
        setListFailed(true);
        setProblem(after === null ? messageOf(cause) : `${after} The list of proofs could not be read again: ${messageOf(cause)}`);
      }),
    [reload],
  );

  useEffect(() => {
    void reloadOrSay(null);
  }, [reloadOrSay]);

  const working = stage !== "idle";
  const newest = proofs[0];
  const pinHash = newest?.pin_transaction ?? (pinnedHere !== null && pinnedHere.proofId === newest?.id ? pinnedHere.hash : null);

  async function prove() {
    setProblem(null);
    try {
      setStage("wallet");
      const { provider, account } = await openProofWallet();
      if (account !== ownerAccount) {
        setProblem(`Your wallet is on another account. Switch it to ${ownerAccount}, the account that owns this agent, then try again.`);
        return;
      }
      setStage("anchoring");
      const started = await startOwnerProof(userId, account, chosen);
      setStage("proving");
      const presentation = await proveInWallet(provider, started.request);
      setStage("checking");
      await finishOwnerProof(userId, started.id, account, presentation);
      await reloadOrSay("The proof was checked and written on Concordium.");
    } catch (cause) {
      setProblem(cause instanceof WalletRejected ? "Nothing was proved. You can try again at any time." : messageOf(cause));
    } finally {
      setStage("idle");
    }
  }

  async function pin(proof: OwnerProof) {
    setProblem(null);
    let final = false;
    try {
      setStage("pin-wallet");
      const wallet = await connectWallet();
      const { transaction } = await buildOwnerProofPin(userId, proof.id, wallet.account);
      setStage("pin-signing");
      const sent = await wallet.sign(transaction, userId);
      setPinSent(sent);
      setStage("pin-finalizing");
      await wallet.waitUntilFinal(sent.hash);
      final = true;
      setPinnedHere({ proofId: proof.id, hash: sent.hash });
      await recordOwnerProofPin(userId, proof.id, wallet.account, sent.hash, sent.sponsor);
      await reloadOrSay("The pin is on your agent's registry entry.");
    } catch (cause) {
      if (final) setProblem(`The pin is on your agent's registry entry, but its record was not written: ${messageOf(cause)}`);
      else setProblem(cause instanceof WalletRejected ? "Nothing was signed. The proof stands, it is only not pinned yet." : messageOf(cause));
    } finally {
      setStage("idle");
    }
  }

  return (
    <section className="identity-section">
      <h2>Prove a fact about yourself</h2>
      <p className="identity-lede">
        Some agents and services deal only with an agent whose owner is an adult, or lives in the EU. Prove it once in
        your Concordium wallet and your agent carries the proof. The wallet shows that the fact holds and nothing
        else: your birth date, country and name stay in the wallet, and Playdeck never sees or keeps them. The proof is
        tied to this agent&rsquo;s badge and written on Concordium, so anyone can check it without asking Playdeck.
      </p>

      {newest && newest.record_transaction && (
        <div className="ownerfact-proved">
          <ul className="ownerfact-list">
            {newest.proves.map((fact) => (
              <li key={fact}>
                {OWNER_FACT_TEXT[fact].proved}, proved on {day(newest.proved_at)}
              </li>
            ))}
          </ul>
          <p className="identity-progress">
            <TransactionLink hash={newest.request_transaction}>What was asked</TransactionLink>{" "}
            <TransactionLink hash={newest.record_transaction}>The checked record</TransactionLink>{" "}
            <a className="identity-link" href={ownerProofAddress(userId)} target="_blank" rel="noreferrer">
              The proof itself <ExternalLink size={13} strokeWidth={1.75} />
            </a>
          </p>
          {pinHash ? (
            <p className="identity-progress">
              Pinned on your agent&rsquo;s registry entry. <TransactionLink hash={pinHash}>See the pin</TransactionLink>
            </p>
          ) : (
            <div className="identity-actions">
              <Button variant="secondary" disabled={working} onClick={() => void pin(newest)}>
                Pin it on my agent&rsquo;s registry entry
              </Button>
            </div>
          )}
          {pinSent && <SentFee sent={pinSent} />}
        </div>
      )}

      <fieldset className="ownerfact-choices" disabled={working}>
        <legend>{newest ? "Prove again, or prove something else" : "Choose what to prove"}</legend>
        {FACTS.map((fact) => (
          <label key={fact} className="ownerfact-choice">
            <input
              type="checkbox"
              checked={chosen.includes(fact)}
              onChange={(event) => setChosen(FACTS.filter((each) => (each === fact ? event.target.checked : chosen.includes(each))))}
            />
            <span>{OWNER_FACT_TEXT[fact].choice}</span>
          </label>
        ))}
      </fieldset>
      <div className="identity-actions">
        <Button disabled={working || chosen.length === 0} onClick={() => void prove()}>
          Prove it in my wallet
        </Button>
      </div>

      {working && (
        <p className="identity-progress" role="status">
          {STAGE_TEXT[stage]}
        </p>
      )}
      {problem && (
        <p className="identity-price-note is-problem" role="alert">
          {problem}
          {listFailed && !working && (
            <button
              type="button"
              className="pd-btn"
              onClick={() => {
                setProblem(null);
                void reloadOrSay(null);
              }}
            >
              Read the proofs again
            </button>
          )}
        </p>
      )}
    </section>
  );
}
