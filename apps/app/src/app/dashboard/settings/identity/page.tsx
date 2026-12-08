"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import {
  Check,
  ExternalLink,
  ReceiptText,
  ShieldCheck,
  ShieldQuestion,
  ShieldX,
  X,
} from "@/components/ui/icons";
import { PageWait, WaitLine } from "@/components/ui/DotGrid";

import DoorPanel from "@/components/DoorPanel";
import { EmptyState, StatusPill } from "@/components/ui";
import { useDashboard } from "@/contexts/DashboardContext";
import { CHAIN_UI } from "@/lib/chainUi";
import { verifiedOwnerLabel, verifiedOwnerMeaning } from "@/lib/owner-words";
import { AgentWallet } from "./AgentWallet";
import { CallPrice } from "./CallPrice";
import { OffSwitch } from "./OffSwitch";
import { OwnerFacts } from "./OwnerFacts";
import { SentFee } from "./SentFee";
import {
  checkBadge,
  connectWallet,
  getConcordiumConfig,
  getConcordiumState,
  isNoAgentYet,
  messageOf,
  nextConcordiumStep,
  recordSentStep,
  refreshConcordiumState,
  registerWithTestKey,
  WalletRejected,
  type BadgeCheck,
  type ConcordiumConfig,
  type ConcordiumState,
  type SentStep,
  type StepId,
} from "@/lib/concordium";
import "./identity.css";

// What each approval does, in plain words. `standard` is the registry's own name, shown small after the sentence for
// a reader who wants to look it up.
const STEP_COPY: Record<StepId, { title: string; body: string; standard: string }> = {
  bind_key: {
    title: "Tie your agent's key to your account",
    body: "From then on anyone can check which account answers for what your agent signs.",
    standard: "Key Registry, CIS-8",
  },
  register: {
    title: "Register your agent",
    body: "Your agent goes into Concordium's public register of agents and gets a badge that anyone can check.",
    standard: "Agent Registry, CIS-8004",
  },
  pin_card: {
    title: "Pin your agent's card",
    body: "The address and fingerprint of your agent's card, the public file that describes it, go on record, so the card cannot be swapped later.",
    standard: "Agent Registry, CIS-8004",
  },
};

const WALLET_STORE_URL = "https://chromewebstore.google.com/detail/concordium-wallet/mnnkpffndmickbiakofclnpoiajlegmg";

// The checks Concordium's service runs on a badge, in the order they build on each other,
// each said in plain words. Checks the service adds later are not shown until named here.
const CHECK_COPY: [string, string][] = [
  ["on_chain_agent_found", "The agent is in the Agent Registry"],
  ["status_active", "It is active"],
  ["owner_matches", "The owner in the card is the owner on chain"],
  ["card_fetched", "The Agent Card can be fetched"],
  ["hash_matches_on_chain", "The card matches the fingerprint on chain"],
  ["badge_present", "The card carries the badge"],
  ["token_address_matches", "The badge is this agent's"],
  ["contracts_match", "The card names the right registries"],
];

const KEY_CHAINS: Record<string, string> = {
  "eip155:84532": "Base Sepolia",
  "eip155:8453": "Base",
};

/** What the wallet will ask for, said for the number of approvals still missing. */
function approvalsWords(left: number): string {
  if (left === 0) return "Your wallet asks to connect, and the page checks that nothing is left to sign.";
  const times = ["once", "twice", "three times"][left - 1] ?? `${left} times`;
  return `Your wallet asks to connect, then asks you to approve ${times}.`;
}

type Phase =
  | { kind: "idle" }
  | { kind: "connecting" }
  | { kind: "awaiting-connection" }
  | { kind: "preparing" }
  | { kind: "approving" | "finalizing"; step: StepId }
  | { kind: "test-key" }
  | { kind: "checking" };

function progressText(phase: Phase, steps: StepId[]): string | null {
  if (phase.kind === "connecting") return "Looking for your Concordium wallet…";
  if (phase.kind === "awaiting-connection") return "Open your Concordium wallet and approve the connection.";
  if (phase.kind === "preparing") return "Connected. Reading what is left to sign…";
  if (phase.kind === "test-key") return "Signing the missing steps with the test key. This takes about half a minute.";
  if (phase.kind === "checking") return "Asking Concordium to check the badge…";
  if (phase.kind === "approving" || phase.kind === "finalizing") {
    const position = steps.indexOf(phase.step) + 1;
    const doing = phase.kind === "approving" ? "approve it in your wallet" : "waiting for the chain to make it final";
    return `Step ${position} of ${steps.length}: ${doing}`;
  }
  return null;
}

function day(iso: string | null): string | null {
  if (iso === null) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? null
    : date.toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** /dashboard/settings/identity. While the chain screens are off, a short notice stands in for the owner steps. */
export default function IdentitySettingsPage() {
  if (!CHAIN_UI) {
    return (
      <div className="settings-main">
        <EmptyState
          title="This part of Playdeck is switched off for now."
          action={
            <Link className="pd-btn" href="/dashboard/settings">
              Back to settings
            </Link>
          }
        />
      </div>
    );
  }
  return <IdentitySettings />;
}

/** A line under the leading card's buttons: what went wrong, or a plain note, with a way to clear it. */
function Message({ tone, children, onDismiss }: { tone: "error" | "info"; children: ReactNode; onDismiss: () => void }) {
  return (
    <div className={`idp-msg is-${tone}`} role={tone === "error" ? "alert" : "status"}>
      <span>{children}</span>
      <button type="button" className="idp-msg-close" onClick={onDismiss} aria-label="Dismiss">
        <X size={14} strokeWidth={2} aria-hidden="true" />
      </button>
    </div>
  );
}

/** Who stands behind this agent, on Concordium. */
function IdentitySettings() {
  const { user, refreshOwnerVerified } = useDashboard();
  const userId = user?.id;

  const [config, setConfig] = useState<ConcordiumConfig | null>(null);
  const [state, setState] = useState<ConcordiumState | null>(null);
  const [check, setCheck] = useState<BadgeCheck | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [lastSent, setLastSent] = useState<SentStep | null>(null);
  const [missingPersona, setMissingPersona] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Counts the loads asked for, so "Try again" after a failed load reads both again.
  const [loads, setLoads] = useState(0);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    Promise.all([getConcordiumConfig(), getConcordiumState(userId)])
      .then(([loadedConfig, loadedState]) => {
        if (cancelled) return;
        setConfig(loadedConfig);
        setState(loadedState);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        const message = messageOf(cause);
        if (isNoAgentYet(message)) setMissingPersona(true);
        else setLoadError(message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [userId, loads]);

  const loadAgain = () => {
    setLoadError(null);
    setLoading(true);
    setLoads((count) => count + 1);
  };

  const busy = phase.kind !== "idle";

  /**
   * Runs one action with the page marked busy, and shows its failure instead of throwing. With `reread`, a failure
   * reads the chain again: a step may have gone through before a later one failed, and the list must show it done.
   */
  const run = useCallback(
    async (action: () => Promise<void>, reread = false) => {
      setError(null);
      setNotice(null);
      try {
        await action();
      } catch (cause) {
        // Declining in the wallet is the owner's choice. It gets a plain note, not an error.
        if (cause instanceof WalletRejected) setNotice(cause.message);
        else setError(messageOf(cause));
        if (reread && userId) {
          await refreshConcordiumState(userId).then(setState, (readFailure: unknown) =>
            console.info("verified owner: the chain could not be read again after a failed step", readFailure),
          );
        }
      } finally {
        setPhase({ kind: "idle" });
        // A step may have gone through even when a later one failed, so the sidebar's badge is read again either way.
        void refreshOwnerVerified();
      }
    },
    [refreshOwnerVerified, userId],
  );

  const verifyWithWallet = useCallback(() => {
    if (!userId || !config) return;
    void run(async () => {
      setPhase({ kind: "connecting" });
      const wallet = await connectWallet(() => setPhase({ kind: "awaiting-connection" }));
      setPhase({ kind: "preparing" });
      // One pass per step, and a last one that only confirms nothing is left to sign.
      for (let pass = 0; pass <= config.steps.length; pass += 1) {
        const next = await nextConcordiumStep(userId, wallet.account);
        setState(next.state);
        if (next.step === null || next.transaction === null) return;
        setPhase({ kind: "approving", step: next.step });
        const sent = await wallet.sign(next.transaction, userId);
        setLastSent(sent);
        setPhase({ kind: "finalizing", step: next.step });
        // The next pass reads the chain again, so the step must be final before it starts.
        await wallet.waitUntilFinal(sent.hash);
        await recordSentStep(userId, next.step, sent, wallet.account).catch((cause: unknown) =>
          setNotice(`The step went through, but its receipt was not written: ${messageOf(cause)}`),
        );
      }
      // Every step was signed, yet the chain still shows one missing. Read it once more.
      setState(await refreshConcordiumState(userId));
    }, true);
  }, [config, run, userId]);

  const verifyWithTestKey = useCallback(() => {
    if (!userId) return;
    void run(async () => {
      setPhase({ kind: "test-key" });
      setState(await registerWithTestKey(userId));
    }, true);
  }, [run, userId]);

  const runCheck = useCallback(() => {
    if (!userId) return;
    void run(async () => {
      setCheck(null);
      setPhase({ kind: "checking" });
      setCheck(await checkBadge(userId));
    });
  }, [run, userId]);

  if (loading) {
    return (
      <div className="settings-main idp">
        <PageWait label="Loading" />
      </div>
    );
  }

  if (missingPersona) {
    return (
      <div className="settings-main idp">
        <EmptyState
          title="Create your agent first"
          body="Once your agent exists you can put a verified owner behind it here."
        />
      </div>
    );
  }

  if (!state || !config) {
    return (
      <div className="settings-main idp">
        <div className="settings-header">
          <h1 className="display-s">Verified owner</h1>
        </div>
        <section className="idp-panel idp-failed" role="alert">
          <h2>Where your agent stands could not be read</h2>
          <p>{loadError ?? "Nothing came back. Try again in a moment."}</p>
          <div className="idp-actions">
            <button type="button" className="pd-btn pd-btn--primary" onClick={loadAgain}>
              Try again
            </button>
          </div>
        </section>
      </div>
    );
  }

  const verified = state.status === "pinned";
  const switchedOff = state.status === "revoked";
  const network = state.network || config.network || "testnet";
  const nextStep = state.steps.find((step) => !step.done)?.id ?? null;
  const stepsLeft = state.steps.filter((step) => !step.done).length;
  const stepsDone = state.steps.length - stepsLeft;
  const progress = progressText(phase, config.steps);

  const tone = verified ? "verified" : switchedOff ? "off" : "pending";
  const HeroIcon = verified ? ShieldCheck : switchedOff ? ShieldX : ShieldQuestion;
  const pill = verified ? verifiedOwnerLabel(network) : switchedOff ? "Switched off" : "Not verified yet";
  const title = verified
    ? "Your agent has a verified owner"
    : switchedOff
      ? "This agent is switched off"
      : "Your agent has no verified owner yet";
  const lede = verified
    ? verifiedOwnerMeaning(network)
    : switchedOff
      ? "It was switched off on Concordium from its owner's account. Outside agents no longer accept its badge."
      : stepsDone === 0
        ? `${state.steps.length} approvals from your Concordium wallet put you on record as its owner.`
        : `${stepsDone} of ${state.steps.length} approvals are done. ${stepsLeft === 1 ? "One is" : `${stepsLeft} are`} left.`;
  const updated = day(state.updated_at);

  return (
    <div className="settings-main idp">
      <div className="settings-header">
        <h1 className="display-s">Verified owner</h1>
        <p className="body secondary">
          Your agent acts for you, so anyone it talks to should be able to check that an accountable person stands
          behind it. Concordium records that: your account owns the agent, and its badge lets anyone check it without
          learning who you are.
        </p>
        <p className="body secondary">
          What a verified owner means today: on the test network the identity behind an account is a test identity, and
          on the main network it is an identity that an identity provider has checked.
        </p>
      </div>

      <section className={`idp-hero is-${tone}`} aria-labelledby="idp-hero-title">
        <div className="idp-hero-head">
          <span className="idp-hero-ico" aria-hidden="true">
            <HeroIcon size={26} />
          </span>
          <div className="idp-hero-words">
            <StatusPill pulsing={false} className={`idp-pill is-${tone}`}>
              {pill}
            </StatusPill>
            <h2 id="idp-hero-title">{title}</h2>
            <p>{lede}</p>
          </div>
        </div>

        {!verified && !switchedOff && (
          <>
            <div className="idp-actions">
              <button type="button" className="pd-btn pd-btn--primary idp-main" onClick={verifyWithWallet} disabled={busy}>
                <ShieldCheck size={16} aria-hidden="true" />
                Verify with your Concordium wallet
              </button>
              {config.dev_signer && (
                <button type="button" className="pd-btn" onClick={verifyWithTestKey} disabled={busy}>
                  Use this machine&rsquo;s test key
                </button>
              )}
            </div>
            <p className="idp-hint">
              Each step runs on Concordium {network}. Playdeck pays the fee for a step when it can; when it cannot, your
              account pays it, a fraction of a test CCD. After each step this page says who paid.
              {config.dev_signer && config.dev_owner_account
                ? ` The test key signs as ${config.dev_owner_account} and exists for local development only.`
                : ""}
            </p>
          </>
        )}

        {verified && (
          <div className="idp-actions">
            <button type="button" className="pd-btn pd-btn--primary idp-main" onClick={runCheck} disabled={busy}>
              {check ? "Run Concordium’s check again" : "Run Concordium’s check"}
            </button>
            <a className="identity-link" href="https://www.playdeck.co/#check" target="_blank" rel="noreferrer">
              Open the public checker <ExternalLink size={13} aria-hidden="true" />
            </a>
          </div>
        )}

        {progress && <WaitLine label={progress} className="idp-wait" />}
        {lastSent && <SentFee sent={lastSent} />}
        {error && (
          <Message tone="error" onDismiss={() => setError(null)}>
            {error}
          </Message>
        )}
        {notice && (
          <Message tone="info" onDismiss={() => setNotice(null)}>
            {notice}
          </Message>
        )}

        {verified && check && (
          <div className="idp-check">
            <p className={check.badge_valid ? "idp-check-verdict is-pass" : "idp-check-verdict is-fail"} role="status">
              {check.badge_valid ? <Check size={15} strokeWidth={2.5} /> : <X size={15} strokeWidth={2.5} />}
              {check.badge_valid
                ? "Concordium's registry service says the badge is valid."
                : "Concordium's registry service found a problem with the badge."}
            </p>
            <ul className="identity-checks">
              {CHECK_COPY.filter(([key]) => key in check.checks).map(([key, label]) => {
                const passed = check.checks[key] === true;
                return (
                  <li key={key} className={passed ? "is-pass" : "is-fail"}>
                    {passed ? <Check size={14} strokeWidth={2.5} /> : <X size={14} strokeWidth={2.5} />}
                    <span>{label}</span>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {(state.owner_account || state.token_id || state.badge || state.key || updated) && (
          <dl className="idp-facts">
            {state.owner_account && (
              <div>
                <dt>Owner account</dt>
                <dd className="is-mono">{state.owner_account}</dd>
              </div>
            )}
            {state.token_id && (
              <div>
                <dt>Agent number</dt>
                <dd>
                  <span className="is-mono">{state.token_id}</span>
                  <small>in the Agent Registry</small>
                </dd>
              </div>
            )}
            {state.badge && (
              <div>
                <dt>Badge</dt>
                <dd className="is-mono">{state.badge}</dd>
              </div>
            )}
            {state.key && (
              <div>
                <dt>Your agent&rsquo;s key</dt>
                <dd>
                  <span className="is-mono">{state.key.address}</span>
                  <small>{KEY_CHAINS[state.key.namespace] ?? state.key.namespace}</small>
                </dd>
              </div>
            )}
            {verified && state.card_url && (
              <div>
                <dt>Agent Card</dt>
                <dd className="is-mono">
                  <a href={state.card_url} target="_blank" rel="noreferrer">
                    {state.card_url}
                  </a>
                </dd>
              </div>
            )}
            {updated && (
              <div>
                <dt>Chain last read</dt>
                <dd>{updated}</dd>
              </div>
            )}
          </dl>
        )}
      </section>

      {!verified && !switchedOff && (
        <>
          <section className="identity-section">
            <h2>Before you start</h2>
            <ol className="idp-before">
              <li>
                <a href={WALLET_STORE_URL} target="_blank" rel="noreferrer">
                  Install the Concordium Wallet <ExternalLink size={12} aria-hidden="true" />
                </a>
                , a browser extension from the Chrome Web Store.
              </li>
              <li>
                In the wallet, choose Testnet and make an identity. It is a test identity and takes a couple of
                minutes.
              </li>
              <li>
                Press Request CCD in the wallet to get free test CCD. You need it only when Playdeck cannot pay a fee
                for you.
              </li>
              <li>
                Come back here and press Verify with your Concordium wallet. {approvalsWords(stepsLeft)} All of it takes
                about five minutes.
              </li>
            </ol>
          </section>

          <section className="identity-section">
            <h2>
              {state.steps.length} approvals, each signed by your own account
            </h2>
            <ol className="idp-steps">
              {state.steps.map((step, position) => {
                const copy = STEP_COPY[step.id];
                return (
                  <li
                    key={step.id}
                    className={`idp-step${step.done ? " is-done" : ""}${step.id === nextStep ? " is-next" : ""}`}
                  >
                    <span className="idp-step-mark" aria-hidden="true">
                      {step.done ? <Check size={14} strokeWidth={2.5} /> : position + 1}
                    </span>
                    <div>
                      <h3>
                        {copy.title}
                        {step.done && <span className="idp-step-state">Done</span>}
                        {step.id === nextStep && <span className="idp-step-state is-next">Next</span>}
                      </h3>
                      <p>
                        {copy.body} <small>{copy.standard}</small>
                      </p>
                    </div>
                  </li>
                );
              })}
            </ol>
          </section>
        </>
      )}

      {verified && userId && state.owner_account && (
        <CallPrice
          userId={userId}
          saved={state.price_micro_ccd}
          ownerAccount={state.owner_account}
          onSaved={(microCcd) => setState((known) => (known ? { ...known, price_micro_ccd: microCcd } : known))}
        />
      )}

      {verified && userId && state.owner_account && (
        <AgentWallet userId={userId} ownerAccount={state.owner_account} agentNumber={state.token_id} />
      )}

      {verified && userId && state.owner_account && <OwnerFacts userId={userId} ownerAccount={state.owner_account} />}

      {verified && userId && (
        <section className="identity-section">
          <h2>Who may ask your agent</h2>
          <DoorPanel userId={userId} />
        </section>
      )}

      <section className="identity-section">
        <h2>Who called your agent</h2>
        <p className="identity-lede">
          Every agent that calls your agent is checked on Concordium first: its request must be signed with a key that
          an accountable owner has bound to their account. Each decision is written down as a receipt.
        </p>
        <Link className="identity-link" href="/dashboard/receipts">
          <ReceiptText size={14} aria-hidden="true" /> Open your receipts
        </Link>
      </section>

      {verified && userId && (
        <OffSwitch
          userId={userId}
          agentNumber={state.token_id}
          testKey={config.dev_signer === true}
          onSwitchedOff={(next) => {
            setState(next);
            void refreshOwnerVerified();
          }}
        />
      )}
    </div>
  );
}
