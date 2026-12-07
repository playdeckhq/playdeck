"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Check, ExternalLink, LockKeyhole, RefreshCw, X } from "@/components/ui/icons";
import { DotGrid } from "@/components/ui/DotGrid";
import { Ticks } from "@/components/ui/Ticks";

import { apiGet } from "@/lib/api";
import type { Sealing } from "@/lib/learned";
import { shortOf } from "@/lib/receipts";
import { getVaultStatus, type VaultStatus } from "@/lib/vault";

const CHECKED = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

type Standing = { tone: "ok" | "moving" | "server"; title: string };

function standingOf(sealing: Sealing | null, vault: VaultStatus | null): Standing {
  if (sealing && sealing.facts > 0 && sealing.by_server === 0 && vault?.trusted) {
    return { tone: "ok", title: "Sealed by the vault" };
  }
  if (sealing && sealing.by_vault > 0) return { tone: "moving", title: "Moving into the vault" };
  if (sealing && sealing.facts === 0 && sealing.vault_holds_key) return { tone: "ok", title: "Ready in the vault" };
  return { tone: "server", title: "Encrypted on our server" };
}

/** Who can open what the persona learned: the vault's live proof, and how many facts it already holds. */
export default function VerifyPanel({ sealing }: { sealing: Sealing | null }) {
  // Undefined while the first check is on its way; null when the API did not answer.
  const [vault, setVault] = useState<VaultStatus | null | undefined>(undefined);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void getVaultStatus().then((status) => {
      if (!cancelled) setVault(status);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  async function checkAgain() {
    setChecking(true);
    try {
      setVault(await apiGet<VaultStatus>("/api/vault/status?fresh=true", { noCache: true }));
    } catch (cause) {
      console.error("Checking the vault again failed", cause);
      setVault(null);
    } finally {
      setChecking(false);
    }
  }

  const standing = standingOf(sealing, vault ?? null);
  const reportUrl = vault?.app_id ? `https://trust.phala.com/app/${encodeURIComponent(vault.app_id)}` : null;

  return (
    <aside className={`lrn-verify is-${standing.tone}`} aria-labelledby="lrn-verify-title">
      <div className="lrn-verify-head">
        <span className="lrn-verify-ico" aria-hidden="true">
          <LockKeyhole size={16} />
        </span>
        <div>
          <h2 id="lrn-verify-title">Who can open this</h2>
          <b>{standing.title}</b>
        </div>
      </div>

      {sealing && sealing.facts > 0 && (
        <div className="lrn-meter">
          <Ticks done={sealing.by_vault} total={sealing.facts} />
          <p>
            <b>{sealing.by_vault}</b> of {sealing.facts} {sealing.facts === 1 ? "fact" : "facts"} sealed by the vault
            {sealing.by_server > 0 && `, ${sealing.by_server} still on this server’s key`}
          </p>
        </div>
      )}

      <p className="lrn-verify-note">
        {sealing?.vault_holds_key
          ? "Your memory key is sealed by the vault. This server can use it only after the vault opens it, and forgets it within ten minutes. Facts still on the server’s key move into the vault the next time they are read."
          : "Until the vault is running, new facts are encrypted on our server. They move into the vault the next time they are read with it running, and nothing is lost in between."}
      </p>

      {vault === undefined ? (
        <p className="lrn-verify-note">Checking the vault…</p>
      ) : vault === null || !vault.configured ? (
        <p className="lrn-verify-note">This server has no vault to check yet.</p>
      ) : !vault.reachable ? (
        <p className="lrn-verify-note">
          The vault is not running right now. Its proof is checked again each time it comes up.
        </p>
      ) : (
        <>
          <ul className="lrn-checks">
            <ProofLine ok={!vault.fake}>
              {vault.fake ? "Running without sealed hardware" : "Running on Phala Cloud, Intel TDX"}
            </ProofLine>
            <ProofLine ok={vault.quote_verified === true}>The hardware&rsquo;s signed statement checks out</ProofLine>
            <ProofLine ok={vault.bound_to_key === true}>Made for this vault&rsquo;s key, just now</ProofLine>
            <ProofLine ok={vault.code_matches === true}>The code is the one we published</ProofLine>
          </ul>
          <dl className="pd-kv">
            {vault.compose_hash && (
              <div>
                <dt>Code</dt>
                <dd>
                  <code title={vault.compose_hash}>{shortOf(vault.compose_hash, 6)}</code>
                </dd>
              </div>
            )}
            {vault.checked_at && (
              <div>
                <dt>Checked</dt>
                <dd>{CHECKED.format(new Date(vault.checked_at))}</dd>
              </div>
            )}
          </dl>
          {!vault.trusted && vault.problem && <p className="lrn-verify-note">The check did not pass: {vault.problem}.</p>}
        </>
      )}

      <div className="lrn-verify-actions">
        <button type="button" className="pd-btn" onClick={() => void checkAgain()} disabled={checking}>
          {checking ? <DotGrid /> : <RefreshCw size={13} aria-hidden="true" />}
          {checking ? "Checking…" : "Check again"}
        </button>
        {reportUrl && (
          <a className="pd-btn" href={reportUrl} target="_blank" rel="noreferrer">
            Public report
            <ExternalLink size={12} aria-hidden="true" />
          </a>
        )}
      </div>
    </aside>
  );
}

function ProofLine({ ok, children }: { ok: boolean; children: ReactNode }) {
  return (
    <li className={ok ? "is-ok" : "is-not"}>
      {ok ? <Check size={13} aria-hidden="true" /> : <X size={13} aria-hidden="true" />}
      <span>{children}</span>
      <span className="sr-only">{ok ? "holds" : "does not hold"}</span>
    </li>
  );
}
