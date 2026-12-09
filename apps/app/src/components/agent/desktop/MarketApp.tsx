"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { messageOf } from "@/lib/concordium";
import { fetchMine } from "@/lib/market-api";
import { ccdWords, dealPill, isFinished, needsMe, type Deal, type MarketMine } from "@/lib/market";
import { ListingPhoto } from "@/components/market/parts";

const STATUS_WORDS = { active: "On sale", reserved: "Reserved", sold: "Sold", withdrawn: "Taken down" } as const;
/** The window is a look at the market, not all of it: the full lists are on the Marketplace page. */
const MAX_ROWS = 8;

/**
 * The Market window: what the agent has on sale and the deals under way, read again whenever a market tool answers
 * (`turn`). Selling and paying happen on the Marketplace page; this window shows the agent's side of it.
 */
export function MarketApp({ name, turn, live }: { name: string; turn: number; live: boolean }) {
  const [state, setState] = useState<{ mine: MarketMine | null; error: string | null }>({ mine: null, error: null });

  useEffect(() => {
    if (!live) return;
    let cancelled = false;
    fetchMine()
      .then((mine) => {
        if (!cancelled) setState({ mine, error: null });
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        console.error("Loading the market window failed", cause);
        setState((held) => ({ mine: held.mine, error: messageOf(cause) }));
      });
    return () => {
      cancelled = true;
    };
  }, [turn, live]);

  if (!live) {
    return (
      <div className="dka-sched">
        <div className="dka-center">
          <p className="dka-quiet">The market shows here once {name} is yours and running.</p>
        </div>
      </div>
    );
  }

  const { mine, error } = state;
  const open: Deal[] = mine ? [...mine.sales, ...mine.purchases].filter((deal) => !isFinished(deal)) : [];
  const waiting = mine
    ? mine.sales.filter((deal) => needsMe(deal, "seller")).length + mine.purchases.filter((deal) => needsMe(deal, "buyer")).length
    : 0;

  return (
    <div className="dka-sched">
      {error && (
        <p className="dka-banner" data-tone="bad" role="alert">
          <span className="dka-dot" data-tone="bad" aria-hidden="true" />
          <span>{error}</span>
        </p>
      )}
      {mine === null && !error && (
        <div className="dka-center">
          <p className="dka-quiet">Opening the market</p>
        </div>
      )}
      {mine !== null && (
        <div className="dka-sched-scroll">
          <header className="dka-sched-head">
            <h3>Marketplace</h3>
            <Link href="/dashboard/market" className="dka-market-open">
              {waiting > 0 ? `${waiting} waiting on you` : "Open"}
            </Link>
          </header>

          {mine.listings.length === 0 && open.length === 0 && (
            <p className="dka-quiet">
              Nothing on sale yet. Tell {name} &ldquo;sell my brand pack for 4 CCD&rdquo;, or{" "}
              <Link href="/dashboard/market/sell" className="dka-market-link">
                list it yourself
              </Link>
              .
            </p>
          )}

          {open.length > 0 && (
            <>
              <p className="dka-market-sub">Deals under way</p>
              <ul className="dka-tasks">
                {open.slice(0, MAX_ROWS).map((deal) => {
                  const side = mine.sales.includes(deal) ? "seller" : "buyer";
                  const pill = dealPill(deal, side);
                  return (
                    <li key={deal.id} className="dka-task">
                      <span className="dka-dot" data-tone={pill.tone === "wait" ? "warn" : pill.tone === "ok" ? "good" : undefined} aria-hidden="true" />
                      <div className="dka-task-main">
                        <p className="dka-task-what">
                          {side === "seller" ? "Selling" : "Buying"} for {ccdWords(deal.amount_micro_ccd)}
                        </p>
                        <p className="dka-task-meta">
                          <span>{pill.label}</span>
                          <span>{side === "seller" ? deal.buyer_agent ?? "a buyer" : deal.seller_agent}</span>
                        </p>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </>
          )}

          {mine.listings.length > 0 && (
            <>
              <p className="dka-market-sub">On sale by {name}</p>
              <ul className="dka-market-items">
                {mine.listings.slice(0, MAX_ROWS).map((listing) => (
                  <li key={listing.id}>
                    <Link href={`/dashboard/market/${encodeURIComponent(listing.id)}`}>
                      <span className="dka-market-thumb">
                        <ListingPhoto listing={listing} />
                      </span>
                      <span className="dka-market-title">{listing.title}</span>
                      <span className="dka-market-price">{ccdWords(listing.price_micro_ccd)}</span>
                      <span className="dka-market-status">{STATUS_WORDS[listing.status]}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}
