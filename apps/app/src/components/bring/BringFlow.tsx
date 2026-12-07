"use client";

import { useState, type ReactNode } from "react";
import { Check, Copy, ExternalLink, Info, Lock } from "@/components/ui/icons";

import { SentFee } from "@/app/dashboard/settings/identity/SentFee";
import {
  SOLANA_DEVNET,
  buildBind,
  buildPin,
  buildRegister,
  checkBadgeUrl,
  configLines,
  connectEthereum,
  connectSolana,
  personalSign,
  readPastedBinding,
  recordBringStep,
  revealText,
  signCommand,
  solanaSign,
  startBringing,
  utf8Hex,
  type BringStep,
  type Built,
  type ChainAgent,
  type KeyKind,
  type Started,
} from "@/lib/bring";
import { WalletRejected, connectWallet, isRejection, messageOf, type SentStep, type Wallet } from "@/lib/concordium";

import { ShortKey } from "./ShortKey";

type CallStep = Exclude<BringStep, "switch_off">;
type StepState = { state: "idle" | "working" | "done" | "failed"; sent?: SentStep; note?: string };

const KIND_WORDS: Record<KeyKind, { label: string; hint: string }> = {
  evm: { label: "An Ethereum-style address", hint: "A key on an EVM chain, for example Base Sepolia." },
  solana: { label: "A Solana address", hint: "A key from a Solana wallet or keypair file." },
  nochain: { label: "My agent has no chain", hint: "Make it a key with npx linkgate keygen --out ./agent.key" },
};

const STEP_WORDS: Record<CallStep, string> = {
  bind_key: "Bind the agent's key to your account",
  register: "Register the agent",
  pin_card: "Pin the agent's card",
};

/** What each step asks of the owner, in one line. A finished step says what was done there instead. */
const STEP_ASKS = {
  owner: "The account that will stand behind the agent.",
  key: "Its name, what it does, and one signature from its own key.",
  bind_key: "Your wallet approves a call that ties the agent's key to your account.",
  register: "Your wallet approves a call that adds the agent to Concordium's Agent Registry.",
  pin_card: "Your wallet approves a call that pins the agent's card, so anyone can check it has not changed.",
} as const;

type Stage = "done" | "ready" | "working" | "failed" | "waiting";

const STAGE_WORDS: Record<Stage, string> = {
  done: "Done",
  ready: "Ready",
  working: "Waiting for your wallet and the chain",
  failed: "Did not go through",
  waiting: "Waiting for the step before",
};

interface StepProps {
  number: number;
  title: string;
  summary: ReactNode;
  stage: Stage;
  children?: ReactNode;
}

/** One step as a card: its number, its name, one line about it, and where it stands. Its body is what the owner does there. */
function Step({ number, title, summary, stage, children }: StepProps) {
  return (
    <li className={`bring-step is-${stage}`}>
      <span className="bring-step-no" aria-hidden="true">
        {number}
      </span>
      <div className="bring-step-head">
        <h3>{title}</h3>
        <p>{summary}</p>
      </div>
      <span className={`bring-stage is-${stage}`}>
        {stage === "done" && <Check size={14} aria-hidden="true" />}
        {stage === "waiting" && <Lock size={13} aria-hidden="true" />}
        {STAGE_WORDS[stage]}
      </span>
      <div className="bring-step-body">{children}</div>
    </li>
  );
}

// The registry's index can take a few seconds to list a new agent after its call is final.
const INDEX_READS = 6;
const INDEX_WAIT_MS = 3_000;
const wait = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

interface Props {
  userId: string;
  onBrought: () => void;
}

/** The whole "Bring your agent" flow on one screen: the key, its signature, three approvals and the result. */
export default function BringFlow({ userId, onBrought }: Props) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [kind, setKind] = useState<KeyKind>("nochain");
  const [method, setMethod] = useState<"wallet" | "command">("command");
  const [evmChain, setEvmChain] = useState("eip155:84532");
  const [owner, setOwner] = useState<Wallet | null>(null);
  const [started, setStarted] = useState<Started | null>(null);
  const [signature, setSignature] = useState<string | null>(null);
  const [pasted, setPasted] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [steps, setSteps] = useState<Record<CallStep, StepState>>({ bind_key: { state: "idle" }, register: { state: "idle" }, pin_card: { state: "idle" } });
  const [cardUrl, setCardUrl] = useState("");
  const [serviceUrl, setServiceUrl] = useState("");
  const [toHost, setToHost] = useState<string | null>(null);
  const [agent, setAgent] = useState<ChainAgent | null>(null);
  const [verdict, setVerdict] = useState<{ valid: boolean; issues: string[] } | null>(null);
  const [copied, setCopied] = useState(false);

  const chain = kind === "evm" ? evmChain : SOLANA_DEVNET;
  const named = name.trim() !== "" && description.trim() !== "";

  async function task(label: string, work: () => Promise<void>) {
    setBusy(label);
    setProblem(null);
    try {
      await work();
    } catch (cause) {
      setProblem(cause instanceof WalletRejected || isRejection(cause) ? "You did not approve it, so nothing was sent or signed." : messageOf(cause));
    } finally {
      setBusy(null);
    }
  }

  const connectOwner = () => task("owner", async () => setOwner(await connectWallet()));

  const signInWallet = () =>
    task("key", async () => {
      if (!owner) return;
      if (kind === "evm") {
        const { address, chain: label } = await connectEthereum();
        setEvmChain(label);
        const { text } = await revealText(userId, address);
        const reveal = await personalSign(address, utf8Hex(text));
        const answer = await startBringing(userId, { kind, owner_account: owner.account, address, chain: label, reveal_signature: reveal });
        setStarted(answer);
        setSignature(await personalSign(address, `0x${answer.statement_hex}`));
      } else {
        const publicKey = await connectSolana();
        const answer = await startBringing(userId, { kind, owner_account: owner.account, public_key: publicKey, chain: SOLANA_DEVNET });
        setStarted(answer);
        setSignature(await solanaSign(answer.statement_hex));
      }
    });

  const usePasted = () =>
    task("key", async () => {
      if (!owner) return;
      const binding = readPastedBinding(pasted);
      if (binding === null) throw new Error("That is not the line linkgate sign-binding prints. Paste the whole line, starting with {.");
      if (binding.owner !== owner.account) throw new Error(`That line was signed for ${binding.owner}. Run the command again with your account, ${owner.account}.`);
      const answer = await startBringing(userId, { kind, owner_account: owner.account, public_key: binding.public_key_hex, chain: binding.chain });
      if (answer.key.public_key_hex.toLowerCase() !== binding.public_key_hex.toLowerCase()) {
        throw new Error("The key in that line is not the key Playdeck read back. Run the command again.");
      }
      setStarted(answer);
      setSignature(binding.signature_hex);
    });

  async function send(step: CallStep, built: Built) {
    if (!owner) return;
    if (built.done || built.transaction === null) {
      setSteps((now) => ({ ...now, [step]: { state: "done", note: "Already on Concordium." } }));
      return;
    }
    setSteps((now) => ({ ...now, [step]: { state: "working" } }));
    try {
      const sent = await owner.sign(built.transaction, userId);
      await owner.waitUntilFinal(sent.hash);
      setSteps((now) => ({ ...now, [step]: { state: "done", sent } }));
      await recordBringStep(userId, step, sent, owner.account, name.trim());
    } catch (cause) {
      setSteps((now) => ({ ...now, [step]: { state: "failed", note: messageOf(cause) } }));
      throw cause;
    }
  }

  const bind = () =>
    task("bind_key", async () => {
      if (!owner || !started || !signature) return;
      await send("bind_key", await buildBind(userId, started.key, owner.account, signature));
    });

  const register = () =>
    task("register", async () => {
      if (!owner || !started) return;
      await send("register", await buildRegister(userId, started.key, owner.account));
      for (let read = 0; read < INDEX_READS; read += 1) {
        const again = await buildRegister(userId, started.key, owner.account);
        if (again.agent) {
          setAgent(again.agent);
          return;
        }
        await wait(INDEX_WAIT_MS);
      }
      throw new Error("The agent is registered, and Concordium's index does not list it yet. Try the next step in a minute.");
    });

  const pin = () =>
    task("pin_card", async () => {
      if (!owner || !started) return;
      const card = { name: name.trim(), description: description.trim(), ...(cardUrl.trim() ? { card_url: cardUrl.trim() } : {}), ...(serviceUrl.trim() ? { service_url: serviceUrl.trim() } : {}) };
      const built = await buildPin(userId, started.key, owner.account, card);
      if (built.agent) setAgent(built.agent);
      if (!built.hosted && built.served === false) {
        setToHost(built.card_text);
        throw new Error(`Put the card below at ${built.card_url}, exactly as it is, then pin it again. Nothing was sent.`);
      }
      setToHost(null);
      await send("pin_card", built);
      onBrought();
      if (built.agent?.badge) await check(built.agent.badge);
    });

  async function check(badge: string) {
    // Concordium's own service answers any browser, so this is its word, not Playdeck's.
    try {
      const answer = await fetch(checkBadgeUrl(badge), { cache: "no-store" });
      const body: unknown = await answer.json();
      const record = typeof body === "object" && body !== null ? (body as { badge_valid?: unknown; issues?: unknown }) : {};
      setVerdict({ valid: record.badge_valid === true, issues: Array.isArray(record.issues) ? record.issues.map(String) : [] });
    } catch (cause) {
      setVerdict({ valid: false, issues: [`its check could not be reached from this browser (${messageOf(cause)}); open the link`] });
    }
  }

  const stageOf = (step: CallStep, ready: boolean): Stage => {
    const now = steps[step].state;
    return now === "done" ? "done" : now === "working" ? "working" : now === "failed" ? "failed" : ready ? "ready" : "waiting";
  };

  const keyReady = started !== null && signature !== null;
  const bound = steps.bind_key.state === "done";
  const registered = steps.register.state === "done" && agent !== null;
  const pinned = steps.pin_card.state === "done";

  return (
    <section className="bring-flow" aria-labelledby="bring-flow-title">
      <h2 className="bring-title" id="bring-flow-title">
        Give an agent a verified owner
      </h2>
      <p className="bring-lede">Connect your wallet, prove the agent&apos;s key is yours, and register it on Concordium.</p>

      <ol className="bring-steps">
        <Step
          number={1}
          title="Your Concordium account"
          stage={owner ? "done" : "ready"}
          summary={
            owner ? (
              <>
                Connected: <ShortKey value={owner.account} />
              </>
            ) : (
              STEP_ASKS.owner
            )
          }
        >
          {!owner && (
            <button type="button" className="pd-btn pd-btn--primary" onClick={connectOwner} disabled={busy !== null}>
              {busy === "owner" ? "Waiting for your wallet…" : "Connect Concordium wallet"}
            </button>
          )}
        </Step>

        <Step
          number={2}
          title="The agent and its key"
          stage={keyReady ? "done" : owner ? "ready" : "waiting"}
          summary={
            keyReady && started ? (
              <>
                {name.trim()} · Signed by <ShortKey value={started.key.address} /> under {started.key.namespace}
                {started.bound_to === owner?.account ? ", and already bound to your account" : ""}
              </>
            ) : (
              STEP_ASKS.key
            )
          }
        >
          {owner && !keyReady && (
            <>
              <div className="bring-fields">
                <label className="wal-label">
                  Name
                  <input className="wal-input" value={name} onChange={(event) => setName(event.target.value)} maxLength={80} placeholder="Research bot" disabled={keyReady} />
                </label>
                <label className="wal-label">
                  What it does
                  <input className="wal-input" value={description} onChange={(event) => setDescription(event.target.value)} maxLength={400} placeholder="Finds and summarises papers." disabled={keyReady} />
                </label>
              </div>
              <fieldset className="wal-fieldset" disabled={keyReady}>
                <legend>Which key is the agent&apos;s</legend>
                {(Object.keys(KIND_WORDS) as KeyKind[]).map((choice) => (
                  <label className="wal-check" key={choice}>
                    <input type="radio" name="bring-kind" checked={kind === choice} onChange={() => { setKind(choice); if (choice === "nochain") setMethod("command"); }} />
                    {KIND_WORDS[choice].label}
                    <small className="bring-hint">{KIND_WORDS[choice].hint}</small>
                  </label>
                ))}
              </fieldset>
              {kind !== "evm" && (
                <p className="bring-note">
                  An ed25519 key is bound under the label {SOLANA_DEVNET} (Solana devnet), even when it lives on no chain: today a gate checks
                  ed25519 signatures only from keys with a Solana label. The key holds nothing on Solana.
                </p>
              )}
              {kind !== "nochain" && !keyReady && (
                <div className="bring-tabs" role="radiogroup" aria-label="How the key signs">
                  <label className="wal-check">
                    <input type="radio" name="bring-method" checked={method === "wallet"} onChange={() => setMethod("wallet")} />
                    It is in a wallet in this browser
                  </label>
                  <label className="wal-check">
                    <input type="radio" name="bring-method" checked={method === "command"} onChange={() => setMethod("command")} />
                    It is on a server or in a file
                  </label>
                </div>
              )}
              {!keyReady && method === "wallet" && kind !== "nochain" && (
                <>
                  <p className="bring-note">
                    {kind === "evm"
                      ? "Your wallet asks twice: once so Playdeck can read the key's public half, once to sign the statement that names your Concordium account. Neither moves anything."
                      : "Your Solana wallet signs the statement that names your Concordium account. It moves nothing."}
                  </p>
                  <button type="button" className="pd-btn pd-btn--primary" onClick={signInWallet} disabled={!owner || !named || busy !== null}>
                    {busy === "key" ? "Waiting for the agent's wallet…" : "Sign with the agent's wallet"}
                  </button>
                </>
              )}
              {!keyReady && method === "command" && (
                <>
                  {kind === "evm" && (
                    <label className="wal-label">
                      Chain of the key
                      <input className="wal-input" value={evmChain} onChange={(event) => setEvmChain(event.target.value.trim())} placeholder="eip155:84532" />
                    </label>
                  )}
                  <p className="bring-note">Run this where the agent&apos;s key is. It signs and sends nothing else, and prints one line.</p>
                  <pre className="bring-code">{owner ? signCommand(kind, owner.account, chain) : "Connect your Concordium wallet to see the command."}</pre>
                  <label className="wal-label">
                    The line it printed
                    <textarea className="wal-input bring-paste" value={pasted} onChange={(event) => setPasted(event.target.value)} rows={3} placeholder='{"v":1,"owner":"…","signature_hex":"…"}' />
                  </label>
                  <button type="button" className="pd-btn pd-btn--primary" onClick={usePasted} disabled={!owner || !named || pasted.trim() === "" || busy !== null}>
                    {busy === "key" ? "Checking…" : "Use this signature"}
                  </button>
                </>
              )}
            </>
          )}
        </Step>

        {(["bind_key", "register", "pin_card"] as CallStep[]).map((step, index) => {
          const ready = step === "bind_key" ? keyReady : step === "register" ? bound : registered;
          const action = step === "bind_key" ? bind : step === "register" ? register : pin;
          const state = steps[step];
          const stage = stageOf(step, ready);
          return (
            <Step
              key={step}
              // The two steps before these are the account and the key.
              number={index + 3}
              title={STEP_WORDS[step]}
              stage={stage}
              summary={stage === "done" ? (state.note ?? "Final on Concordium.") : STEP_ASKS[step]}
            >
              {step === "pin_card" && ready && state.state !== "done" && (
                <div className="bring-fields">
                  <label className="wal-label">
                    Your card address (optional)
                    <input className="wal-input" value={cardUrl} onChange={(event) => setCardUrl(event.target.value)} placeholder="Leave empty and Playdeck serves the card" />
                  </label>
                  <label className="wal-label">
                    Where other agents reach it (optional)
                    <input className="wal-input" value={serviceUrl} onChange={(event) => setServiceUrl(event.target.value)} placeholder="https://bot.example/a2a" />
                  </label>
                  <p className="bring-note">
                    {cardUrl.trim()
                      ? "You serve the card at your address. Playdeck writes it for you and pins it once your address serves it exactly."
                      : "Playdeck serves the card at a Playdeck address and pins its hash. Anyone can check the two match."}
                  </p>
                </div>
              )}
              {stage !== "done" && stage !== "waiting" && (
                <button type="button" className="pd-btn pd-btn--primary" onClick={action} disabled={!ready || busy !== null}>
                  {busy === step ? "Waiting…" : state.state === "failed" ? "Try again" : "Approve in your wallet"}
                </button>
              )}
              {state.sent && <SentFee sent={state.sent} />}
              {stage === "failed" && state.note && <p className="bring-note is-problem">{state.note}</p>}
              {step === "pin_card" && toHost && <pre className="bring-code">{toHost}</pre>}
            </Step>
          );
        })}
      </ol>

      {problem && (
        <p className="bring-note is-problem" role="alert">
          {problem}
        </p>
      )}

      {pinned && agent?.badge && (
        <section className="bring-result" aria-label="Your agent on Concordium">
          <h3>
            Agent {agent.token_id}, badge <code>{agent.badge}</code>
          </h3>
          <p className="bring-note">
            {verdict === null
              ? "Asking Concordium…"
              : verdict.valid
                ? "Concordium says: valid."
                : `Concordium does not call it valid yet: ${verdict.issues.join("; ") || "no reason given"}.`}{" "}
            <a className="identity-link" href={checkBadgeUrl(agent.badge)} target="_blank" rel="noreferrer">
              Concordium&apos;s own check <ExternalLink size={13} strokeWidth={1.75} />
            </a>
          </p>
          <p className="bring-note">Give the agent its identity: put these in its environment, or in the env of its linkgate MCP entry.</p>
          <pre className="bring-code">{configLines(kind, started?.key.namespace ?? chain, agent.badge)}</pre>
          <button
            type="button"
            className="pd-btn"
            onClick={() => {
              void navigator.clipboard.writeText(configLines(kind, started?.key.namespace ?? chain, agent.badge ?? "")).then(() => setCopied(true));
            }}
          >
            <Copy size={14} aria-hidden="true" /> {copied ? "Copied" : "Copy"}
          </button>
        </section>
      )}

      <p className="bring-foot">
        <Info size={15} aria-hidden="true" />
        <span>
          Any agent that can sign an HTTP request works, for example one whose key lives on Base Sepolia or on Solana devnet.
          Your Concordium wallet approves three calls. Playdeck pays the fees when this is the account that owns your agent, so it
          needs no CCD; otherwise your wallet asks you to pay them, and each step says why.
        </span>
      </p>
    </section>
  );
}
