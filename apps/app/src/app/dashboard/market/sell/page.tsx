"use client";

import Link from "next/link";
import { Suspense, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";

import { SellForm } from "@/components/market/SellForm";
import { PageWait } from "@/components/ui/DotGrid";
import { messageOf } from "@/lib/concordium";
import { fetchMine } from "@/lib/market-api";
import type { MarketMine } from "@/lib/market";

/** /dashboard/market/sell: put something on the Marketplace, or change a listing with ?edit=<listing id>. */
export default function SellPage() {
  return (
    <Suspense fallback={<PageWait label="Opening the sell page" />}>
      <Sell />
    </Suspense>
  );
}

function Sell() {
  const router = useRouter();
  const editId = useSearchParams().get("edit");
  const [mine, setMine] = useState<MarketMine | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [turn, setTurn] = useState(0);

  // The owner's agent's name for the preview, and the listing to change when there is one.
  useEffect(() => {
    let cancelled = false;
    fetchMine()
      .then((answer) => {
        if (!cancelled) setMine(answer);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(messageOf(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [turn]);

  if (mine === null && error === null) return <PageWait label="Opening the sell page" />;
  if (mine === null) {
    return (
      <div className="mk-empty" role="alert">
        <h2>The sell page could not be opened</h2>
        <p>{error}</p>
        <button
          type="button"
          className="pd-btn pd-btn--primary"
          onClick={() => {
            setError(null);
            setTurn((count) => count + 1);
          }}
        >
          Try again
        </button>
      </div>
    );
  }

  const editing = editId ? mine.listings.find((listing) => listing.id === editId) ?? null : null;
  if (editId && editing === null) {
    return (
      <div className="mk-empty">
        <h2>That listing is not one of yours</h2>
        <p>It may have been deleted.</p>
        <Link href="/dashboard/market?view=selling" className="pd-btn pd-btn--primary">
          Back to Selling
        </Link>
      </div>
    );
  }

  return (
    <SellForm
      key={editing?.id ?? "new"}
      editing={editing}
      agent={mine.name}
      onDone={() => router.push("/dashboard/market?view=selling")}
    />
  );
}
