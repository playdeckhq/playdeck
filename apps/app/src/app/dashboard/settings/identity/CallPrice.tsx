"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ReceiptText } from "@/components/ui/icons";

import { Button, Input } from "@/components/ui";
import { ccdOf, getCallPrice, messageOf, microCcdOf, setCallPrice } from "@/lib/concordium";
import { shortOf } from "@/lib/receipts";

interface CallPriceProps {
  userId: string;
  /** The saved price in micro CCD, as digits. Null when calls cannot be paid in CCD. */
  saved: string | null;
  /** The owner's Concordium account, which is paid. */
  ownerAccount: string;
  onSaved: (microCcd: string | null) => void;
}

/** What a field holds: empty (this unit is not taken), an amount, or something that is not an amount. */
function read(typed: string): { amount: bigint | null; invalid: boolean } {
  if (typed.trim() === "") return { amount: null, invalid: false };
  const amount = microCcdOf(typed);
  return { amount, invalid: amount === null };
}

const same = (amount: bigint | null, saved: string | null) => (amount === null ? saved === null : saved !== null && amount === BigInt(saved));

/** The owner's price for one call to their persona, in CCD, EUDemo (a test euro token) or both: shown, set and cleared. */
export function CallPrice({ userId, saved, ownerAccount, onSaved }: CallPriceProps) {
  const [typed, setTyped] = useState(saved === null ? "" : ccdOf(BigInt(saved)));
  const [savedEudemo, setSavedEudemo] = useState<string | null>(null);
  const [typedEudemo, setTypedEudemo] = useState("");
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // The identity page's state names only the CCD price; the EUDemo price is read from the price itself.
  useEffect(() => {
    let current = true;
    getCallPrice(userId).then(
      (price) => {
        if (!current) return;
        setSavedEudemo(price.eudemo);
        setTypedEudemo(price.eudemo === null ? "" : ccdOf(BigInt(price.eudemo)));
      },
      (cause: unknown) => {
        if (current) setProblem(messageOf(cause));
      },
    );
    return () => {
      current = false;
    };
  }, [userId]);

  const ccd = read(typed);
  const eudemo = read(typedEudemo);
  const unchanged = same(ccd.amount, saved) && same(eudemo.amount, savedEudemo);
  const free = saved === null && savedEudemo === null;

  async function save(next: { microCcd: bigint | null; eudemo: bigint | null }) {
    setSaving(true);
    setProblem(null);
    try {
      const price = await setCallPrice(userId, next);
      onSaved(price.micro_ccd);
      setSavedEudemo(price.eudemo);
      setTyped(price.micro_ccd === null ? "" : ccdOf(BigInt(price.micro_ccd)));
      setTypedEudemo(price.eudemo === null ? "" : ccdOf(BigInt(price.eudemo)));
    } catch (cause) {
      setProblem(messageOf(cause));
    } finally {
      setSaving(false);
    }
  }

  const asked = [saved === null ? null : `${ccdOf(BigInt(saved))} CCD`, savedEudemo === null ? null : `${ccdOf(BigInt(savedEudemo))} EUDemo`].filter(
    (words): words is string => words !== null,
  );

  return (
    <section className="identity-section">
      <h2>Price for a call</h2>
      <p className="identity-lede">
        You can ask outside agents to pay before their call reaches your agent. An agent is first checked on
        Concordium, then asked for your price. The money goes straight to your account, {shortOf(ownerAccount, 6)},
        and the network fee is carried by the gate, so the caller needs no CCD for fees. On testnet this is
        test CCD. You can also take EUDemo (test euro token); a caller then picks either.
      </p>

      <form
        className="identity-price"
        onSubmit={(event) => {
          event.preventDefault();
          if (!ccd.invalid && !eudemo.invalid) void save({ microCcd: ccd.amount, eudemo: eudemo.amount });
        }}
      >
        <label className="identity-price-field">
          <span className="sr-only">Price for one call, in CCD. Leave empty to take no CCD.</span>
          <Input
            inputMode="decimal"
            autoComplete="off"
            placeholder="0.02"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            aria-invalid={ccd.invalid}
            disabled={saving}
          />
          <span aria-hidden="true">CCD</span>
        </label>
        <label className="identity-price-field is-eudemo">
          <span className="sr-only">Price for one call, in EUDemo (test euro token). Leave empty to take no EUDemo.</span>
          <Input
            inputMode="decimal"
            autoComplete="off"
            placeholder="0.50"
            value={typedEudemo}
            onChange={(event) => setTypedEudemo(event.target.value)}
            aria-invalid={eudemo.invalid}
            disabled={saving}
          />
          <span aria-hidden="true">EUDemo</span>
        </label>
        <Button type="submit" disabled={saving || ccd.invalid || eudemo.invalid || unchanged || (ccd.amount === null && eudemo.amount === null)}>
          {saving ? "Saving…" : "Save price"}
        </Button>
        {!free && (
          <Button type="button" variant="secondary" disabled={saving} onClick={() => void save({ microCcd: null, eudemo: null })}>
            Make calls free
          </Button>
        )}
      </form>

      {(ccd.invalid || eudemo.invalid) && (
        <p className="identity-price-note is-problem">A price is between 0.000001 and 1000, with at most six decimal places.</p>
      )}
      {eudemo.amount !== null && (
        <p className="identity-price-note">
          EUDemo moves only between accounts on its allow list. The account calls are paid to must be on it: ask for EUDemo
          at allowlist.testnet.concordium.com from the wallet that holds that account. Until then the price is refused.
        </p>
      )}
      {problem && (
        <p className="identity-price-note is-problem" role="alert">
          {problem}
        </p>
      )}
      <p className="identity-price-note" role="status">
        {asked.length === 0 ? "Calls to your agent are free." : `Agents pay ${asked.join(" or ")} for each call.`}{" "}
        <Link className="identity-link" href="/dashboard/receipts">
          <ReceiptText size={14} strokeWidth={1.75} /> Payments show in your receipts
        </Link>
      </p>
    </section>
  );
}
