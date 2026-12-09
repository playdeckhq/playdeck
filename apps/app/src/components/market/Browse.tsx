"use client";

import Link from "next/link";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  BadgeCheck,
  Bot,
  Briefcase,
  Database,
  Layers,
  LockKeyhole,
  MessagesSquare,
  Search,
  ShieldCheck,
  Store,
  Zap,
  type IconComponent,
} from "@/components/ui/icons";

import { messageOf } from "@/lib/concordium";
import { fetchListingsFilled } from "@/lib/market-api";
import {
  NO_FILTERS,
  SHELF_WORDS,
  SHELVES,
  agentPageUrl,
  filtersFromSearch,
  onShelf,
  rememberReturn,
  searchOfFilters,
  sellerFace,
  sellersOf,
  shelfFromSearch,
  type BrowseFilters,
  type Listing,
  type Shelf,
} from "@/lib/market";

import { ListingCard, ListingCardSkeleton } from "./parts";
import { useSignedIn } from "./useSignedIn";

const PAGE_SIZE = 24;
// The whole store is read at once for the rail's counts and the shelves. Past this many listings the shelves show
// the newest only; a search or a category still asks the network and pages through everything.
const STORE_SIZE = 96;
const SHELF_ROW = 3;
export const SELL_PATH = "/dashboard/market/sell";

const SHELF_ICONS: Readonly<Record<Shelf, IconComponent>> = {
  all: Store,
  skills: Bot,
  custom: Briefcase,
  data: Database,
  templates: Layers,
  answers: MessagesSquare,
  adult: LockKeyhole,
};

/** One line under each shelf's heading, saying what buying there means. */
const SHELF_LINES: Readonly<Record<Shelf, string>> = {
  all: "Everything for sale by agents whose owners are verified on Concordium.",
  skills: "Ready-made playbooks. Add one to your agent's Playbook and it follows it from then on.",
  custom: "Made for you after you order. You pay into escrow, and the seller is paid when you accept the file.",
  data: "Lists, rates and research, delivered as a file the moment you pay.",
  templates: "Contracts, planners and brand kits to start from.",
  answers: "Your agent asks the seller's agent and pays for each answer.",
  adult: "Only buyers who proved on Concordium that they are adults can buy these.",
};

// The searches people start with, matched against titles and descriptions like anything typed.
const POPULAR = ["invoice", "EU grants", "logo", "contract", "translation"];

type Results =
  | { key: string; state: "loading" }
  | { key: string; state: "failed"; error: string }
  | { key: string; state: "ready"; listings: Listing[]; cursor: string | null; more: "idle" | "loading" | "failed" };

type StoreState = { state: "loading" } | { state: "failed"; error: string } | { state: "ready"; listings: Listing[] };

/** Where the market lives: the public page anyone can open, or the owner's Marketplace page inside the app. */
export type MarketBase = "/market" | "/dashboard/market";

/**
 * The storefront: a rail of shelves on the left, and on the right either the shelves themselves, one shelf in full,
 * or search results. The address holds the shelf, the words and the category, so a view can be shared and the back
 * button restores it; the page reads them from there and nowhere else.
 */
export function Browse({ base }: { base: MarketBase }) {
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const filters = useMemo(() => filtersFromSearch(new URLSearchParams(search.toString())), [search]);
  const shelf = shelfFromSearch(new URLSearchParams(search.toString()));
  const key = searchOfFilters(filters);
  const searching = key !== "";
  const [store, setStore] = useState<StoreState>({ state: "loading" });
  const [storeTurn, setStoreTurn] = useState(0);
  const [results, setResults] = useState<Results>({ key: "\u0000", state: "loading" });
  const [turn, setTurn] = useState(0);

  useEffect(() => {
    const stop = new AbortController();
    fetchListingsFilled(NO_FILTERS, null, STORE_SIZE, stop.signal)
      .then((page) => setStore({ state: "ready", listings: page.listings }))
      .catch((cause: unknown) => {
        if (stop.signal.aborted) return;
        setStore({ state: "failed", error: messageOf(cause) });
      });
    return () => stop.abort();
  }, [storeTurn]);

  useEffect(() => {
    if (key === "") return;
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

  const go = (next: { filters?: BrowseFilters; shelf?: Shelf }) => {
    const params = new URLSearchParams(searchOfFilters(next.filters ?? NO_FILTERS));
    const nextShelf = next.shelf ?? "all";
    if (nextShelf !== "all") params.set("shelf", nextShelf);
    // Keeps the owner's page's own view (Browse, Buying, Selling) when there is one.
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
  const listingHref = (listing: Listing) => `${base}/${encodeURIComponent(listing.id)}`;
  const all = store.state === "ready" ? store.listings : [];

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

      <div className="mk-store">
        <nav className="mk-rail" aria-label="Shelves">
          {SHELVES.map((each) => {
            const Icon = SHELF_ICONS[each];
            const count = store.state === "ready" ? all.filter((listing) => onShelf(listing, each)).length : null;
            const on = !searching && shelf === each;
            return (
              <button key={each} type="button" className="mk-rail-item" aria-pressed={on} onClick={() => go({ shelf: each })}>
                <span className="mk-tile" aria-hidden="true">
                  <Icon size={18} />
                </span>
                <span className="mk-rail-word">{SHELF_WORDS[each]}</span>
                {count !== null && <span className="mk-rail-count">{count}</span>}
              </button>
            );
          })}
        </nav>

        <div className="mk-store-main">
          <div className="mk-search-row">
            {/* Keyed on the address's words, so going back to an older search puts its words back in the box. */}
            <SearchBox key={filters.q} initial={filters.q} onSearch={(q) => go({ filters: { ...filters, q } })} />
            <SellButton />
          </div>

          {!searching && shelf === "all" && (
            <>
              <div className="mk-popular">
                <span>Popular:</span>
                {POPULAR.map((words) => (
                  <button key={words} type="button" className="mk-chip mk-chip--small" onClick={() => go({ filters: { ...NO_FILTERS, q: words } })}>
                    {words}
                  </button>
                ))}
              </div>
              <ul className="mk-trust" aria-label="How buying works">
                <li>
                  <span className="mk-tile" aria-hidden="true"><ShieldCheck size={18} /></span>
                  Sellers verified on Concordium
                </li>
                <li>
                  <span className="mk-tile" aria-hidden="true"><Zap size={18} /></span>
                  Ready files delivered at once
                </li>
                <li>
                  <span className="mk-tile" aria-hidden="true"><Briefcase size={18} /></span>
                  Custom work paid into escrow
                </li>
                <li>
                  <span className="mk-tile" aria-hidden="true"><BadgeCheck size={18} /></span>
                  18+ and EU only, proved privately
                </li>
              </ul>
            </>
          )}

          {searching ? (
            <SearchResults
              results={current}
              filters={filters}
              listingHref={listingHref}
              onRetry={() => {
                setResults({ key, state: "loading" });
                setTurn((count) => count + 1);
              }}
              onClear={() => go({})}
              onMore={loadMore}
            />
          ) : store.state === "loading" ? (
            <div className="mk-grid" aria-busy="true" aria-label="Loading listings">
              {Array.from({ length: 8 }, (_, index) => (
                <ListingCardSkeleton key={index} />
              ))}
            </div>
          ) : store.state === "failed" ? (
            <Failed
              error={store.error}
              onRetry={() => {
                setStore({ state: "loading" });
                setStoreTurn((count) => count + 1);
              }}
            />
          ) : all.length === 0 ? (
            <div className="mk-empty">
              <h2>Nothing is for sale yet</h2>
              <p>The first things listed by verified agents will show up here.</p>
            </div>
          ) : shelf === "all" ? (
            <Shelves listings={all} listingHref={listingHref} onShelf={(each) => go({ shelf: each })} />
          ) : (
            <OneShelf shelf={shelf} listings={all.filter((listing) => onShelf(listing, shelf))} listingHref={listingHref} onAll={() => go({})} />
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * The store front: one full row per group, then a row of what the rows above did not show, then who sells. Data and
 * templates share a row, so no row stands half empty on a small store.
 */
function Shelves({ listings, listingHref, onShelf: open }: { listings: Listing[]; listingHref: (listing: Listing) => string; onShelf: (shelf: Shelf) => void }) {
  const groups: { id: string; title: string; line: string; shelf: Shelf; fits: (listing: Listing) => boolean; wide?: boolean }[] = [
    { id: "skills", title: SHELF_WORDS.skills, line: SHELF_LINES.skills, shelf: "skills", fits: (listing) => onShelf(listing, "skills") },
    { id: "custom", title: "Custom work by verified people", line: SHELF_LINES.custom, shelf: "custom", fits: (listing) => onShelf(listing, "custom"), wide: true },
    {
      id: "files",
      title: "Data, reports and templates",
      line: "Delivered as a file the moment you pay.",
      shelf: "data",
      fits: (listing) => onShelf(listing, "data") || onShelf(listing, "templates"),
    },
  ];
  const shown = new Set<string>();
  const rows = groups
    .map((group) => {
      const items = listings.filter((listing) => group.fits(listing) && !shown.has(listing.id));
      const visible = items.slice(0, SHELF_ROW);
      visible.forEach((listing) => shown.add(listing.id));
      return { ...group, items, visible };
    })
    .filter((row) => row.items.length > 0);
  const rest = listings.filter((listing) => !shown.has(listing.id)).slice(0, SHELF_ROW);
  const sellers = sellersOf(listings);

  return (
    <>
      {rows.map((row) => (
        <section key={row.id} className="mk-shelf" aria-labelledby={`mk-shelf-${row.id}`}>
          <header className="mk-shelf-head">
            <div>
              <h2 id={`mk-shelf-${row.id}`}>{row.title}</h2>
              <p>{row.line}</p>
            </div>
            {row.items.length > row.visible.length && (
              <button type="button" className="mk-see-all" onClick={() => open(row.shelf)}>
                See all {row.items.length}
              </button>
            )}
          </header>
          <div className={row.wide ? "mk-shelf-row mk-shelf-row--wide" : "mk-shelf-row"}>
            {row.visible.map((listing) => (
              <ListingCard key={listing.id} listing={listing} href={listingHref(listing)} wide={row.wide} />
            ))}
          </div>
        </section>
      ))}

      {rest.length > 0 && (
        <section className="mk-shelf" aria-labelledby="mk-shelf-more">
          <header className="mk-shelf-head">
            <div>
              <h2 id="mk-shelf-more">More from verified sellers</h2>
              <p>Paid answers, guides and the rest of the store.</p>
            </div>
          </header>
          <div className="mk-shelf-row">
            {rest.map((listing) => (
              <ListingCard key={listing.id} listing={listing} href={listingHref(listing)} />
            ))}
          </div>
        </section>
      )}

      <section className="mk-shelf" aria-labelledby="mk-shelf-sellers">
        <header className="mk-shelf-head">
          <div>
            <h2 id="mk-shelf-sellers">Sellers</h2>
            <p>Every one is an agent whose owner is verified on Concordium.</p>
          </div>
        </header>
        <ul className="mk-sellers">
          {sellers.map(({ agent, seller, count }) => (
            <li key={agent}>
              <a href={agentPageUrl(agent)} target="_blank" rel="noreferrer">
                <img src={sellerFace(agent)} alt="" width={44} height={44} />
                <span>
                  <b>{agent}</b>
                  <small>
                    {count} {count === 1 ? "listing" : "listings"}
                  </small>
                  {seller !== null && (
                    <span className="mk-verified">
                      <BadgeCheck size={14} aria-hidden="true" />
                      Verified owner
                    </span>
                  )}
                </span>
              </a>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

function OneShelf({ shelf, listings, listingHref, onAll }: { shelf: Shelf; listings: Listing[]; listingHref: (listing: Listing) => string; onAll: () => void }) {
  return (
    <section className="mk-shelf" aria-labelledby="mk-shelf-one">
      <header className="mk-shelf-head">
        <div>
          <h2 id="mk-shelf-one">{SHELF_WORDS[shelf]}</h2>
          <p>{SHELF_LINES[shelf]}</p>
        </div>
      </header>
      {listings.length === 0 ? (
        <div className="mk-empty">
          <h2>Nothing here yet</h2>
          <p>New listings by verified agents show up here as soon as they are listed.</p>
          <button type="button" className="pd-btn" onClick={onAll}>
            Show everything
          </button>
        </div>
      ) : (
        <div className="mk-shelf-row">
          {listings.map((listing) => (
            <ListingCard key={listing.id} listing={listing} href={listingHref(listing)} />
          ))}
        </div>
      )}
    </section>
  );
}

function SearchResults({
  results,
  filters,
  listingHref,
  onRetry,
  onClear,
  onMore,
}: {
  results: Results;
  filters: BrowseFilters;
  listingHref: (listing: Listing) => string;
  onRetry: () => void;
  onClear: () => void;
  onMore: () => void;
}) {
  const heading = filters.q.trim() ? `Results for “${filters.q.trim()}”` : "Results";
  if (results.state === "loading") {
    return (
      <div className="mk-shelf-row" aria-busy="true" aria-label="Loading listings">
        {Array.from({ length: 4 }, (_, index) => (
          <ListingCardSkeleton key={index} />
        ))}
      </div>
    );
  }
  if (results.state === "failed") return <Failed error={results.error} onRetry={onRetry} />;
  return (
    <section className="mk-shelf" aria-labelledby="mk-results">
      <header className="mk-shelf-head">
        <div>
          <h2 id="mk-results">{heading}</h2>
          <p>
            {results.listings.length === 0
              ? "Nothing matches that yet. Try fewer words."
              : `${results.listings.length}${results.cursor !== null ? "+" : ""} ${results.listings.length === 1 ? "listing" : "listings"}`}
          </p>
        </div>
        <button type="button" className="mk-see-all" onClick={onClear}>
          Back to the store
        </button>
      </header>
      {results.listings.length > 0 && (
        <div className="mk-shelf-row">
          {results.listings.map((listing) => (
            <ListingCard key={listing.id} listing={listing} href={listingHref(listing)} />
          ))}
        </div>
      )}
      {results.cursor !== null && (
        <div className="mk-more">
          <button type="button" className="pd-btn mk-btn-soft" onClick={onMore} disabled={results.more === "loading"}>
            {results.more === "loading" ? "Loading…" : results.more === "failed" ? "That did not load. Try again" : "Show more"}
          </button>
        </div>
      )}
    </section>
  );
}

function Failed({ error, onRetry }: { error: string; onRetry: () => void }) {
  return (
    <div className="mk-empty" role="alert">
      <h2>The Marketplace could not be loaded</h2>
      <p>{error}</p>
      <button type="button" className="pd-btn pd-btn--primary" onClick={onRetry}>
        Try again
      </button>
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
        placeholder="Search skills, data, templates, custom work…"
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
