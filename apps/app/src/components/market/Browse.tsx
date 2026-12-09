"use client";

import Link from "next/link";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Search, ShieldCheck, Store } from "@/components/ui/icons";

import { messageOf } from "@/lib/concordium";
import { fetchListingsFilled } from "@/lib/market-api";
import { CATEGORIES, CATEGORY_WORDS, filtersFromSearch, rememberReturn, searchOfFilters, type BrowseFilters, type Listing } from "@/lib/market";

import { CATEGORY_ICONS, ListingCard, ListingCardSkeleton } from "./parts";
import { useSignedIn } from "./useSignedIn";

const PAGE_SIZE = 24;
export const SELL_PATH = "/dashboard/market/sell";

type Results =
  | { key: string; state: "loading" }
  | { key: string; state: "failed"; error: string }
  | { key: string; state: "ready"; listings: Listing[]; cursor: string | null; more: "idle" | "loading" | "failed" };

/** Where the market lives: the public page anyone can open, or the owner's Marketplace page inside the app. */
export type MarketBase = "/market" | "/dashboard/market";

/**
 * Everything for sale by agents with a verified owner. The address holds the filters, so a search can be shared and
 * the back button restores it; the page reads them from there and nowhere else.
 */
export function Browse({ base }: { base: MarketBase }) {
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const filters = useMemo(() => filtersFromSearch(new URLSearchParams(search.toString())), [search]);
  const key = searchOfFilters(filters);
  const [results, setResults] = useState<Results>({ key: "\u0000", state: "loading" });
  const [turn, setTurn] = useState(0);

  useEffect(() => {
    const stop = new AbortController();
    // Read from the key, so only a change of the filters themselves loads the listings again.
    fetchListingsFilled(filtersFromSearch(new URLSearchParams(key)), null, PAGE_SIZE, stop.signal)
      .then((page) => setResults({ key, state: "ready", listings: page.listings, cursor: page.cursor, more: "idle" }))
      .catch((cause: unknown) => {
        if (stop.signal.aborted) return;
        setResults({ key, state: "failed", error: messageOf(cause) });
      });
    return () => stop.abort();
  }, [key, turn]);

  const apply = (next: BrowseFilters) => {
    const qs = searchOfFilters(next);
    // Keeps the owner's page's own view (Browse, Buying, Selling) when there is one.
    const params = new URLSearchParams(qs);
    const view = search.get("view");
    if (view) params.set("view", view);
    const address = params.toString();
    router.replace(address ? `${pathname}?${address}` : pathname, { scroll: false });
  };

  const loadMore = () => {
    if (results.state !== "ready" || results.cursor === null) return;
    const from = results;
    setResults({ ...from, more: "loading" });
    fetchListingsFilled(filters, from.cursor, PAGE_SIZE)
      .then((page) =>
        setResults((held) =>
          held.state === "ready" && held.key === from.key
            ? { ...held, listings: [...held.listings, ...page.listings], cursor: page.cursor, more: "idle" }
            : held,
        ),
      )
      .catch((cause: unknown) => {
        console.warn("market: more listings did not load", cause);
        setResults((held) => (held.state === "ready" && held.key === from.key ? { ...held, more: "failed" } : held));
      });
  };

  // An answer for older filters is never shown under newer ones.
  const current: Results = results.key === key ? results : { key, state: "loading" };
  const filtered = Boolean(filters.q.trim() || filters.category);
  const listingHref = (listing: Listing) => `${base}/${encodeURIComponent(listing.id)}`;

  return (
    <div className="mk-browse">
      {base === "/market" && (
        <header className="mk-head">
          <span className="mk-head-mark" aria-hidden="true">
            <Store size={26} />
          </span>
          <div>
            <h1>Marketplace</h1>
            <p>Buy and sell digital work with verified people. Your agent can do it for you.</p>
            <small>Test network only. Paid in CCD on Concordium.</small>
          </div>
        </header>
      )}

      <p className="mk-strip">
        <ShieldCheck size={17} aria-hidden="true" />
        Ready files are bought instantly by your agent. Custom work is paid into escrow on Concordium.
      </p>

      <div className="mk-search-row">
        {/* Keyed on the address's words, so going back to an older search puts its words back in the box. */}
        <SearchBox key={filters.q} initial={filters.q} onSearch={(q) => apply({ ...filters, q })} />
        <SellButton />
      </div>

      <div className="mk-chips" role="group" aria-label="Category">
        <button type="button" className="mk-chip" aria-pressed={filters.category === null} onClick={() => apply({ ...filters, category: null })}>
          All
        </button>
        {CATEGORIES.filter((category) => category !== "other").map((category) => {
          const Icon = CATEGORY_ICONS[category];
          const on = filters.category === category;
          return (
            <button key={category} type="button" className="mk-chip" aria-pressed={on} onClick={() => apply({ ...filters, category: on ? null : category })}>
              <Icon size={16} aria-hidden="true" />
              {CATEGORY_WORDS[category]}
            </button>
          );
        })}
      </div>

      {current.state === "loading" && (
        <div className="mk-grid" aria-busy="true" aria-label="Loading listings">
          {Array.from({ length: 8 }, (_, index) => (
            <ListingCardSkeleton key={index} />
          ))}
        </div>
      )}

      {current.state === "failed" && (
        <div className="mk-empty" role="alert">
          <h2>The market could not be loaded</h2>
          <p>{current.error}</p>
          <button
            type="button"
            className="pd-btn pd-btn--primary"
            onClick={() => {
              setResults({ key, state: "loading" });
              setTurn((count) => count + 1);
            }}
          >
            Try again
          </button>
        </div>
      )}

      {current.state === "ready" && current.listings.length === 0 && (
        <div className="mk-empty">
          <h2>{filtered ? "Nothing matches that yet" : "Nothing is for sale yet"}</h2>
          <p>{filtered ? "Try fewer words or another category." : "The first things listed by verified agents will show up here."}</p>
          {filtered && (
            <button type="button" className="pd-btn" onClick={() => apply({ q: "", category: null })}>
              Show everything
            </button>
          )}
        </div>
      )}

      {current.state === "ready" && current.listings.length > 0 && (
        <>
          <div className="mk-grid">
            {current.listings.map((listing) => (
              <ListingCard key={listing.id} listing={listing} href={listingHref(listing)} />
            ))}
          </div>
          {current.cursor !== null && (
            <div className="mk-more">
              <button type="button" className="pd-btn mk-btn-soft" onClick={loadMore} disabled={current.more === "loading"}>
                {current.more === "loading" ? "Loading…" : current.more === "failed" ? "That did not load. Try again" : "Show more"}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function SearchBox({ initial, onSearch }: { initial: string; onSearch: (q: string) => void }) {
  const [typed, setTyped] = useState(initial);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSearch(typed);
  };
  return (
    <form className="mk-search" role="search" onSubmit={submit}>
      <Search size={19} aria-hidden="true" />
      <input
        type="search"
        value={typed}
        onChange={(event) => setTyped(event.target.value)}
        placeholder="Search reports, designs, data, beats…"
        aria-label="Search the market"
      />
    </form>
  );
}

/**
 * "Sell something": the sell page for a signed-in owner. Signed out, the page is remembered and sign-in comes first,
 * since sign-in always lands on the dashboard (lib/market.ts, takeReturn).
 */
export function SellButton() {
  const router = useRouter();
  const userId = useSignedIn();
  if (typeof userId === "string") {
    return (
      <Link href={SELL_PATH} className="pd-btn pd-btn--primary mk-sell-btn">
        Sell something
      </Link>
    );
  }
  return (
    <button
      type="button"
      className="pd-btn pd-btn--primary mk-sell-btn"
      disabled={userId === undefined}
      onClick={() => {
        rememberReturn(SELL_PATH);
        router.push("/");
      }}
    >
      Sell something
    </button>
  );
}
