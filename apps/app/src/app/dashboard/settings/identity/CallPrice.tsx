"use client";

import { useState } from "react";
import Link from "next/link";
import { ReceiptText } from "lucide-react";

import { Button, Input } from "@/components/ui";
import { ccdOf, messageOf, microCcdOf, setCallPrice } from "@/lib/concordium";
import { shortOf } from "@/lib/receipts";

interface CallPriceProps {
  userId: string;
  /** The saved price in micro CCD, as digits. Null when calls are free. */
  saved: string | null;
  /** The owner's Concordium account, which is paid. */
  ownerAccount: string;
  onSaved: (microCcd: string | null) => void;
}

/** The owner's price for one call to their persona: shown, set and cleared. */
export function CallPrice({ userId, saved, ownerAccount, onSaved }: CallPriceProps) {
  const [typed, setTyped] = useState(saved === null ? "" : ccdOf(BigInt(saved)));
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const amount = microCcdOf(typed);
  const unchanged = amount !== null && saved !== null && amount === BigInt(saved);

  async function save(microCcd: bigint | null) {
    setSaving(true);
    setProblem(null);
    try {
      const price = await setCallPrice(userId, microCcd);
      onSaved(price.micro_ccd);
      setTyped(price.micro_ccd === null ? "" : ccdOf(BigInt(price.micro_ccd)));
    } catch (cause) {
      setProblem(messageOf(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="identity-section">
      <h2>Price for a call</h2>
      <p className="identity-lede">
        You can ask other agents to pay before their call reaches your persona. An agent is first checked on
        Concordium, then asked for your price. The money goes straight to your account, {shortOf(ownerAccount, 6)},
        and the network fee is carried by the gateway, so the caller needs no CCD for fees. On testnet this is
        test CCD.
      </p>

      <form
        className="identity-price"
        onSubmit={(event) => {
          event.preventDefault();
          if (amount !== null) void save(amount);
        }}
      >
        <label className="identity-price-field">
          <span className="sr-only">Price for one call, in CCD</span>
          <Input
            inputMode="decimal"
            autoComplete="off"
            placeholder="0.02"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            aria-invalid={typed.trim() !== "" && amount === null}
            disabled={saving}
          />
          <span aria-hidden="true">CCD</span>
        </label>
        <Button type="submit" disabled={saving || amount === null || unchanged}>
          {saving ? "Saving…" : "Save price"}
        </Button>
        {saved !== null && (
          <Button type="button" variant="secondary" disabled={saving} onClick={() => void save(null)}>
            Make calls free
          </Button>
        )}
      </form>

      {typed.trim() !== "" && amount === null && (
        <p className="identity-price-note is-problem">A price is between 0.000001 and 1000 CCD, with at most six decimal places.</p>
      )}
      {problem && (
        <p className="identity-price-note is-problem" role="alert">
          {problem}
        </p>
      )}
      <p className="identity-price-note" role="status">
        {saved === null ? "Calls to your persona are free." : `Agents pay ${ccdOf(BigInt(saved))} CCD for each call.`}{" "}
        <Link className="identity-link" href="/dashboard/receipts">
          <ReceiptText size={14} strokeWidth={1.75} /> Payments show in your receipts
        </Link>
      </p>
    </section>
  );
}
