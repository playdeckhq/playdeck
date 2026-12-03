"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Check, ExternalLink, ReceiptText, ShieldCheck, X } from "lucide-react";
import { PageWait } from "@/components/ui/DotGrid";

import DoorPanel from "@/components/DoorPanel";
import { Banner, Button, Card, EmptyState, StatusPill } from "@/components/ui";
import { useDashboard } from "@/contexts/DashboardContext";
import { CHAIN_UI } from "@/lib/chainUi";
import { TEST_IDENTITY_NOTE, isTestNetwork, verifiedOwnerLabel } from "@/lib/owner-words";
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

const STEP_COPY: Record<StepId, { title: string; body: string }> = {
  bind_key: {
    title: "Bind your replica's key to your account",
    body: "Key Registry (CIS-8). The replica's key signs a statement naming your account, so nobody can bind a key they do not hold.",
  },
  register: {
    title: "Register your replica as an agent",
    body: "Agent Registry (CIS-8004). The agent's token address becomes its badge.",
  },
  pin_card: {
    title: "Pin the Agent Card",
    body: "The card's address and fingerprint go on chain, so the card cannot be swapped later.",
  },
};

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

type Phase =
  | { kind: "idle" }
  | { kind: "connecting" }
  | { kind: "awaiting-connection" }
  | { kind: "approving" | "finalizing"; step: StepId }
  | { kind: "test-key" }
  | { kind: "checking" };

function progressText(phase: Phase, steps: StepId[]): string | null {
  if (phase.kind === "connecting") return "Looking for your Concordium wallet…";
  if (phase.kind === "awaiting-connection") return "Open your Concordium wallet and approve the connection.";
  if (phase.kind === "test-key") return "Signing the missing steps with the test key. This takes about half a minute.";
  if (phase.kind === "checking") return "Asking Concordium to check the badge…";
  if (phase.kind === "approving" || phase.kind === "finalizing") {
    const position = steps.indexOf(phase.step) + 1;
    const doing = phase.kind === "approving" ? "approve it in your wallet" : "waiting for the chain to make it final";
    return `Step ${position} of ${steps.length}: ${doing}`;
  }
  return null;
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

/** Who stands behind this persona, on Concordium. */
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
        // The API answers "Create your persona first." until onboarding has made one.
        if (message.includes("persona first")) setMissingPersona(true);
        else setError(message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [userId]);

  const busy = phase.kind !== "idle";

  /** Runs one action with the page marked busy, and shows its failure instead of throwing. */
  const run = useCallback(async (action: () => Promise<void>) => {
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (cause) {
      // Declining in the wallet is the owner's choice. It gets a plain note, not an error.
      if (cause instanceof WalletRejected) setNotice(cause.message);
      else setError(messageOf(cause));
    } finally {
      setPhase({ kind: "idle" });
      // A step may have gone through even when a later one failed, so the sidebar's badge is read again either way.
      void refreshOwnerVerified();
    }
  }, [refreshOwnerVerified]);

  const verifyWithWallet = useCallback(() => {
    if (!userId || !config) return;
    void run(async () => {
      setPhase({ kind: "connecting" });
      const wallet = await connectWallet(() => setPhase({ kind: "awaiting-connection" }));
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
    });
  }, [config, run, userId]);

  const verifyWithTestKey = useCallback(() => {
    if (!userId) return;
    void run(async () => {
      setPhase({ kind: "test-key" });
      setState(await registerWithTestKey(userId));
    });
  }, [run, userId]);

  const runCheck = useCallback(() => {
    if (!userId) return;
    void run(async () => {
      setPhase({ kind: "checking" });
      setCheck(await checkBadge(userId));
    });
  }, [run, userId]);

  if (loading) {
    return (
      <div className="settings-main">
        <PageWait label="Loading" />
      </div>
    );
  }

  if (missingPersona) {
    return (
      <div className="settings-main">
        <EmptyState
          title="Create your replica first"
          body="Once your replica exists you can put a verified owner behind it here."
        />
      </div>
    );
  }

  const verified = state?.status === "pinned";
  const switchedOff = state?.status === "revoked";
  const nextStep = state?.steps.find((step) => !step.done)?.id ?? null;
  const progress = config ? progressText(phase, config.steps) : null;
  const network = state?.network ?? config?.network ?? "testnet";

  return (
    <div className="settings-main">
      <div className="settings-header">
        <h1 className="display-s">Verified owner</h1>
        <p className="body secondary">
          Your replica acts for you, so anyone it talks to should be able to check that an accountable
          person stands behind it. Concordium records that: your account owns the replica, and its badge
          lets anyone check it without learning who you are.{isTestNetwork(network) && ` ${TEST_IDENTITY_NOTE}`}
        </p>
      </div>

      {error && <Banner tone="danger" onDismiss={() => setError(null)}>{error}</Banner>}
      {notice && <Banner tone="info" onDismiss={() => setNotice(null)}>{notice}</Banner>}

      {state?.status === "revoked" && (
        <Banner tone="warning">
          This replica was switched off on Concordium from its owner&rsquo;s account. Outside agents no longer
          accept its badge.
        </Banner>
      )}

      {state && (
        <Card className="identity-card">
          <div className="identity-status">
            <StatusPill
              pulsing={false}
              className={verified ? "identity-pill is-verified" : switchedOff ? "identity-pill is-off" : "identity-pill"}
            >
              {verified ? verifiedOwnerLabel(network) : switchedOff ? "Switched off" : "Not verified yet"}
            </StatusPill>
            {verified && state.token_id && <span className="body-s">Agent {state.token_id} in the Agent Registry</span>}
          </div>

          <dl className="identity-facts">
            {state.badge && (
              <>
                <dt>Badge</dt>
                <dd>{state.badge}</dd>
              </>
            )}
            {state.owner_account && (
              <>
                <dt>Owner account</dt>
                <dd>{state.owner_account}</dd>
              </>
            )}
            {state.key && (
              <>
                <dt>Replica key</dt>
                <dd>
                  {state.key.address}
                  <small>{KEY_CHAINS[state.key.namespace] ?? state.key.namespace}</small>
                </dd>
              </>
            )}
            {verified && state.card_url && (
              <>
                <dt>Agent Card</dt>
                <dd>
                  <a href={state.card_url} target="_blank" rel="noreferrer">
                    {state.card_url}
                  </a>
                </dd>
              </>
            )}
          </dl>
        </Card>
      )}

      {state && !verified && state.status !== "revoked" && config && (
        <section className="identity-section">
          <h2>Three steps, each signed by your own account</h2>
          <ol className="identity-steps">
            {state.steps.map((step, position) => (
              <li
                key={step.id}
                className={`identity-step${step.done ? " is-done" : ""}${step.id === nextStep ? " is-next" : ""}`}
              >
                <span className="identity-step-mark" aria-hidden="true">
                  {step.done ? <Check size={14} strokeWidth={2.5} /> : position + 1}
                </span>
                <div>
                  <h3>{STEP_COPY[step.id].title}</h3>
                  <p>{STEP_COPY[step.id].body}</p>
                </div>
              </li>
            ))}
          </ol>

          <div className="identity-actions">
            <Button onClick={verifyWithWallet} disabled={busy} leftIcon={<ShieldCheck size={16} strokeWidth={1.75} />}>
              Verify with your Concordium wallet
            </Button>
            {config.dev_signer && (
              <Button variant="secondary" onClick={verifyWithTestKey} disabled={busy}>
                Use this machine&rsquo;s test key
              </Button>
            )}
          </div>
          <p className="field-hint">
            Your wallet asks you to approve each step. They run on Concordium {network}, so the account
            needs a little test CCD for the fees.
            {config.dev_signer && config.dev_owner_account
              ? ` The test key signs as ${config.dev_owner_account} and exists for local development only.`
              : ""}
          </p>
        </section>
      )}

      {progress && (
        <p className="identity-progress" role="status">
          {progress}
        </p>
      )}
      {lastSent && <SentFee sent={lastSent} />}

      {verified && (
        <section className="identity-section">
          <h2>Check it yourself</h2>
          <div className="identity-actions">
            <Button variant="secondary" onClick={runCheck} disabled={busy}>
              Run Concordium&rsquo;s check
            </Button>
            <a className="identity-link" href="https://www.playdeck.co/#check" target="_blank" rel="noreferrer">
              Open the public checker <ExternalLink size={13} strokeWidth={1.75} />
            </a>
          </div>
          {check && (
            <>
              <Banner tone={check.badge_valid ? "success" : "warning"}>
                {check.badge_valid
                  ? "Concordium's registry service says the badge is valid."
                  : "Concordium's registry service found a problem with the badge."}
              </Banner>
              <ul className="identity-checks">
                {CHECK_COPY.filter(([key]) => key in check.checks).map(([key, label]) => {
                  const passed = check.checks[key] === true;
                  return (
                    <li key={key} className={passed ? "is-pass" : "is-fail"}>
                      {passed ? <Check size={14} strokeWidth={2.5} /> : <X size={14} strokeWidth={2.5} />}
                      {label}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </section>
      )}

      {verified && userId && state?.owner_account && (
        <CallPrice
          userId={userId}
          saved={state.price_micro_ccd}
          ownerAccount={state.owner_account}
          onSaved={(microCcd) => setState((known) => (known ? { ...known, price_micro_ccd: microCcd } : known))}
        />
      )}

      {verified && userId && state?.owner_account && (
        <AgentWallet userId={userId} ownerAccount={state.owner_account} agentNumber={state.token_id} />
      )}

      {verified && userId && state?.owner_account && <OwnerFacts userId={userId} ownerAccount={state.owner_account} />}

      {verified && userId && <DoorPanel userId={userId} />}

      {verified && userId && (
        <OffSwitch
          userId={userId}
          agentNumber={state?.token_id ?? null}
          testKey={config?.dev_signer === true}
          onSwitchedOff={(next) => {
            setState(next);
            void refreshOwnerVerified();
          }}
        />
      )}

      {state && (
        <section className="identity-section">
          <h2>Who called your replica</h2>
          <p className="identity-lede">
            Every agent that calls your replica is checked on Concordium first: its request must be signed with a key
            that an accountable owner has bound to their account. Each decision is written down as a receipt.
          </p>
          <Link className="identity-link" href="/dashboard/receipts">
            <ReceiptText size={14} strokeWidth={1.75} /> Open your receipts
          </Link>
        </section>
      )}
    </div>
  );
}
