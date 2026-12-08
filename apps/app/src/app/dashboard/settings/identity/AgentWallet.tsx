"use client";

import { useEffect, useState } from "react";
import { ExternalLink } from "@/components/ui/icons";

import { Button } from "@/components/ui";
import { accountLink, getPersonaWallet, type PersonaWallet } from "@/lib/budgets";
import {
  buildAgentWalletMove,
  connectWallet,
  messageOf,
  recordSentStep,
  WalletRejected,
  type SentStep,
} from "@/lib/concordium";
import { isAccountAddress } from "@/lib/explorer";
import { registeredWalletOf } from "@/lib/proof";
import { shortOf } from "@/lib/receipts";
import { SentFee } from "./SentFee";

interface AgentWalletProps {
  userId: string;
  ownerAccount: string;
  /** The agent's number in the Agent Registry. Null when the record names none; the registry is then not asked. */
  agentNumber: string | null;
}

type Stage = "idle" | "preparing" | "signing" | "finalizing" | "moved";

const STAGE_TEXT: Partial<Record<Stage, string>> = {
  preparing: "Having the agent's account sign its consent…",
  signing: "Approve the call in your wallet. It names the agent's own account as where it is paid.",
  finalizing: "Signed. Waiting for the chain to make it final…",
  moved: "Done. The Agent Registry now names the agent's own account, and buyers check payments against it.",
};

/** One account as it was read: still on its way, read (null when there is none), or not readable just now. */
type Read = { state: "reading" } | { state: "read"; account: string | null } | { state: "failed" };

const READING: Read = { state: "reading" };
const FAILED: Read = { state: "failed" };

/** The account the vault holds, once checked to be written as an account. */
function ownAccountOf(wallet: PersonaWallet): Read {
  if (!wallet.available) {
    console.info("agent wallet: the vault could not be asked", wallet.problem);
    return FAILED;
  }
  if (!wallet.account) return { state: "read", account: null };
  if (!isAccountAddress(wallet.account)) {
    console.info("agent wallet: the vault answered with something that is not an account");
    return FAILED;
  }
  return { state: "read", account: wallet.account };
}

/** One plain line on whether the wallet Concordium names is the vault's account. Null while there is nothing to say. */
function verdictOf(named: Read, own: Read, ownerAccount: string): string | null {
  if (named.state !== "read" || named.account === null) return null;
  if (own.state === "failed") return "The two cannot be compared until the vault answers.";
  if (own.state !== "read") return null;
  if (own.account === null) return named.account === ownerAccount ? "Buyers pay your own account for now." : null;
  if (named.account === own.account) return "They match: buyers pay the account in the vault.";
  if (named.account === ownerAccount) {
    return "They differ: Concordium names your own account, so buyers pay you, not the account in the vault.";
  }
  return "They differ: Concordium names an account that is neither yours nor the one in the vault.";
}

function AccountLink({ account }: { account: string }) {
  return (
    <a className="identity-link" href={accountLink(account)} target="_blank" rel="noreferrer">
      {shortOf(account, 6)} <ExternalLink size={13} strokeWidth={1.75} />
    </a>
  );
}

function NamedLine({ read, asked }: { read: Read; asked: boolean }) {
  if (!asked) return <>No agent number is on record, so the registry was not asked.</>;
  if (read.state === "reading") return <span className="idp-muted">Reading the wallet Concordium names…</span>;
  if (read.state === "failed") return <>Concordium could not be asked which wallet it names just now.</>;
  if (read.account === null) return <>No wallet named on Concordium yet.</>;
  return <AccountLink account={read.account} />;
}

function OwnLine({ read }: { read: Read }) {
  if (read.state === "reading") return <span className="idp-muted">Reading its own account from the vault…</span>;
  if (read.state === "failed") return <>Its own account could not be read from the vault just now.</>;
  if (read.account === null) return <>There is no account of its own in the vault yet.</>;
  return <AccountLink account={read.account} />;
}

/**
 * Point the persona's agentWallet in the Agent Registry at its own account, so buyers pay the persona and can check
 * on Concordium that they do. Until then it is the owner's account, as the registry sets it at register. Above the
 * button: the wallet the registry names right now, read from the browser, next to the account the vault holds.
 */
export function AgentWallet({ userId, ownerAccount, agentNumber }: AgentWalletProps) {
  const [stage, setStage] = useState<Stage>("idle");
  const [problem, setProblem] = useState<string | null>(null);
  const [sent, setSent] = useState<SentStep | null>(null);
  const [named, setNamed] = useState<Read>(READING);
  const [own, setOwn] = useState<Read>(READING);
  // Counts the reads asked for, so a finished move reads both accounts again.
  const [reads, setReads] = useState(0);
  const working = stage === "preparing" || stage === "signing" || stage === "finalizing";

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const failedRead = (what: string, set: (read: Read) => void) => (cause: unknown) => {
      // A read stopped because the panel closed or asked again has nothing left to show.
      if (signal.aborted) return;
      console.info(`agent wallet: ${what} could not be read`, cause);
      set(FAILED);
    };
    if (agentNumber !== null) {
      registeredWalletOf(agentNumber, signal).then((account) => {
        if (!signal.aborted) setNamed({ state: "read", account });
      }, failedRead("the wallet Concordium names", setNamed));
    }
    getPersonaWallet(userId, signal).then((wallet) => {
      if (!signal.aborted) setOwn(ownAccountOf(wallet));
    }, failedRead("the vault's account", setOwn));
    return () => controller.abort();
  }, [agentNumber, userId, reads]);

  function readAgain() {
    setNamed(READING);
    setOwn(READING);
    setReads((count) => count + 1);
  }

  async function move() {
    setProblem(null);
    try {
      setStage("preparing");
      const wallet = await connectWallet();
      if (wallet.account !== ownerAccount) {
        setProblem(`Your wallet is on another account. Switch it to ${ownerAccount}, the account that owns this agent, then try again.`);
        setStage("idle");
        return;
      }
      const prepared = await buildAgentWalletMove(userId, wallet.account);
      if (prepared.status === "done") {
        setStage("moved");
        readAgain();
        return;
      }
      if (prepared.status === "unavailable" || prepared.transaction === null) {
        setProblem(prepared.reason ?? "Payments stay with your account for now.");
        setStage("idle");
        return;
      }
      setStage("signing");
      const signed = await wallet.sign(prepared.transaction, userId);
      setSent(signed);
      setStage("finalizing");
      await wallet.waitUntilFinal(signed.hash);
      // The move is final on chain from here. A receipt that was not written is said, but it must not read as a
      // failed move, nor offer the button again.
      await recordSentStep(userId, "set_wallet", signed, wallet.account).catch((cause: unknown) =>
        setProblem(`The registry now names the agent's own account, but its receipt was not written: ${messageOf(cause)}`),
      );
      setStage("moved");
      readAgain();
    } catch (cause) {
      setProblem(cause instanceof WalletRejected ? "Nothing was signed. Payments still go to your account." : messageOf(cause));
      setStage("idle");
    }
  }

  const namesVaultAccount = named.state === "read" && own.state === "read" && named.account !== null && named.account === own.account;
  const verdict = verdictOf(named, own, ownerAccount);

  return (
    <section className="identity-section">
      <h2>Where buyers pay</h2>
      <p className="identity-lede">
        The Agent Registry names one account that is paid for this agent&rsquo;s calls. It starts as your account. Point
        it at the agent&rsquo;s own account and buyers that check Concordium pay the agent directly, and refuse to pay
        anyone else.
      </p>
      <dl className="idp-facts idp-facts--panel">
        <div>
          <dt>Concordium names</dt>
          <dd>
            <NamedLine read={named} asked={agentNumber !== null} />
          </dd>
        </div>
        <div>
          <dt>Its own account, in the vault</dt>
          <dd>
            <OwnLine read={own} />
          </dd>
        </div>
      </dl>
      {verdict && (
        <p className="identity-price-note idp-verdict" role="status">
          {verdict}
        </p>
      )}
      <div className="identity-actions agentwallet-actions">
        <Button variant="secondary" disabled={working || stage === "moved" || namesVaultAccount} onClick={() => void move()}>
          Pay the agent&rsquo;s own account
        </Button>
        {(named.state === "failed" || own.state === "failed") && (
          <button type="button" className="pd-btn" onClick={readAgain}>
            Read both again
          </button>
        )}
      </div>
      {STAGE_TEXT[stage] && (
        <p className="identity-price-note" role="status">
          {STAGE_TEXT[stage]}
        </p>
      )}
      {sent && <SentFee sent={sent} />}
      {problem && (
        <p className="identity-price-note is-problem" role="alert">
          {problem}
        </p>
      )}
    </section>
  );
}
