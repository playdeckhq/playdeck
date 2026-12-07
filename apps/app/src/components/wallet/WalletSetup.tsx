"use client";

import { useState } from "react";
import Link from "next/link";
import { Check, Copy, ExternalLink, Fingerprint, KeyRound, Lock } from "@/components/ui/icons";

import { messageOf } from "@/lib/concordium";
import { accountLink, addPasskey, bindWallet, importWallet, shortHash, unlockName, type Passkey, type PersonaWallet } from "@/lib/budgets";
import { passkeysSupported } from "@/lib/webauthn";

interface Props {
  userId: string;
  ownerName: string;
  wallet: PersonaWallet;
  passkeys: Passkey[];
  onChanged: () => void;
}

/**
 * The two things paying needs, in order: an account of the persona's own, held in the vault, and a passkey on this
 * device to approve each spend with.
 */
export default function WalletSetup({ userId, ownerName, wallet, passkeys, onChanged }: Props) {
  const [mode, setMode] = useState<"import" | "bind">("import");
  const [exportText, setExportText] = useState("");
  const [address, setAddress] = useState("");
  const [label, setLabel] = useState(() => unlockName() === "passkey" ? "This device" : `This device (${unlockName()})`);
  const [busy, setBusy] = useState<"account" | "passkey" | null>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const here = typeof window === "undefined" ? "" : window.location.hostname;
  const passkeysHere = passkeys.filter((passkey) => passkey.rp_id === here);

  const run = async (what: "account" | "passkey", action: () => Promise<unknown>, done: string) => {
    setBusy(what);
    setNote(null);
    try {
      await action();
      setNote({ ok: true, text: done });
      setExportText("");
      onChanged();
    } catch (cause) {
      const cancelled = cause instanceof DOMException && cause.name === "NotAllowedError";
      setNote({ ok: false, text: cancelled ? "The passkey prompt was closed. Nothing was added." : messageOf(cause) });
    } finally {
      setBusy(null);
    }
  };

  const readFile = async (file: File | undefined) => {
    if (file) setExportText(await file.text());
  };

  const copyKey = async () => {
    if (!wallet.public_key) return;
    await navigator.clipboard.writeText(wallet.public_key);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <section className="wal-setup" aria-labelledby="wal-setup-title">
      <h2 className="pd-h" id="wal-setup-title">
        Set up paying
      </h2>
      {/* Paying needs the owner at the level "facts", which rests on one fact, adult, proved in the last 90 days
          (services/api/agent/power.py and agent/concordium/payments.py). Setting up below is open at every level. */}
      <p className="wal-line wal-proof">
        <Lock size={12} aria-hidden="true" />
        The agent&apos;s wallet opens once you have proved one fact about yourself: that you are an adult. You prove it in{" "}
        <Link href="/dashboard/settings/identity">Settings, Verified owner</Link>.
      </p>
      <ol className="wal-steps">
        <li className={wallet.account ? "is-done" : undefined}>
          <h3>
            <KeyRound size={14} aria-hidden="true" /> Your agent&apos;s own account
          </h3>
          {!wallet.available && (
            <p className="wal-line">
              The vault is not available right now, so the wallet cannot be set up. Nothing is lost; try again later.
            </p>
          )}
          {wallet.available && wallet.account && (
            <p className="wal-line">
              Testnet account{" "}
              <a href={accountLink(wallet.account)} target="_blank" rel="noreferrer">
                <code title={wallet.account}>{shortHash(wallet.account)}</code> <ExternalLink size={11} aria-hidden="true" />
              </a>
              . Its key is held in the vault and never leaves it.
            </p>
          )}
          {wallet.available && !wallet.account && (
            <>
              <p className="wal-line">Give your agent a testnet account of its own. Your own account is never used to pay.</p>
              <div className="pd-seg wal-seg" role="group" aria-label="How to set up the account">
                <button type="button" className={mode === "import" ? "is-on" : undefined} aria-pressed={mode === "import"} onClick={() => setMode("import")}>
                  Use an account I made
                </button>
                <button type="button" className={mode === "bind" ? "is-on" : undefined} aria-pressed={mode === "bind"} onClick={() => setMode("bind")}>
                  Use the vault&apos;s key
                </button>
              </div>
              {mode === "import" ? (
                <div className="wal-step-body">
                  <p className="wal-hint">
                    Make a new testnet account in the Concordium wallet, export it, and choose the file. The key goes straight into the vault and is not kept anywhere else.
                  </p>
                  <input type="file" accept=".export,.json,application/json" onChange={(event) => void readFile(event.target.files?.[0])} aria-label="Wallet export file" />
                  <button
                    type="button"
                    className="pd-btn pd-btn--primary"
                    disabled={busy !== null || exportText === ""}
                    onClick={() => void run("account", () => importWallet(userId, exportText), "The account is in the vault.")}
                  >
                    {busy === "account" ? "Sealing…" : "Seal it in the vault"}
                  </button>
                </div>
              ) : (
                <div className="wal-step-body">
                  <p className="wal-hint">The vault made a key for your agent. Put this public key on a testnet account, then name the account here.</p>
                  {wallet.public_key && (
                    <button type="button" className="wal-key" onClick={() => void copyKey()} title="Copy the public key">
                      <code>{wallet.public_key}</code>
                      {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                    </button>
                  )}
                  <input className="wal-input" value={address} onChange={(event) => setAddress(event.target.value.trim())} placeholder="Account address" aria-label="Account address" maxLength={60} />
                  <button
                    type="button"
                    className="pd-btn pd-btn--primary"
                    disabled={busy !== null || address.length < 40}
                    onClick={() => void run("account", () => bindWallet(userId, address), "The account is named.")}
                  >
                    {busy === "account" ? "Saving…" : "Use this account"}
                  </button>
                </div>
              )}
            </>
          )}
        </li>
        <li className={passkeysHere.length > 0 ? "is-done" : undefined}>
          <h3>
            <Fingerprint size={14} aria-hidden="true" /> A passkey on this device
          </h3>
          {passkeysHere.length > 0 ? (
            <ul className="wal-keys">
              {passkeysHere.map((passkey) => (
                <li key={passkey.id}>
                  {passkey.label}
                  {!passkey.in_vault && <span className="pd-pill pd-pill--wait">Not in the vault yet</span>}
                </li>
              ))}
            </ul>
          ) : (
            <p className="wal-line">Each spend waits for this tap. It uses your fingerprint, face or device PIN.</p>
          )}
          {passkeysSupported() ? (
            <div className="wal-step-body wal-step-body--row">
              <input className="wal-input" value={label} onChange={(event) => setLabel(event.target.value)} maxLength={60} aria-label="Name for this device" />
              <button
                type="button"
                className="pd-btn"
                disabled={busy !== null || label.trim() === ""}
                onClick={() => void run("passkey", () => addPasskey(userId, label.trim(), ownerName), "The passkey is added.")}
              >
                {busy === "passkey" ? "Waiting for your device…" : passkeysHere.length > 0 ? "Add another" : "Add a passkey"}
              </button>
            </div>
          ) : (
            <p className="wal-line">This browser cannot use passkeys. Open Playdeck on your phone or in a current browser.</p>
          )}
        </li>
      </ol>
      {note && (
        <p className={`wal-line ${note.ok ? "wal-line--ok" : "wal-line--fail"}`} role={note.ok ? "status" : "alert"}>
          {note.text}
        </p>
      )}
    </section>
  );
}
