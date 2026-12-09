"use client";

import Link from "next/link";
import { Suspense, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Store } from "@/components/ui/icons";

import { Browse, SELL_PATH } from "@/components/market/Browse";
import { ConfirmButton, DealRow, DoneRow, EscrowSteps, type Side } from "@/components/market/DealCard";
import { KindTags, ListingCardSkeleton, ListingPhoto, Pill } from "@/components/market/parts";
import { PageWait } from "@/components/ui/DotGrid";
import { AgentFigure } from "@/components/ui";
import { messageOf } from "@/lib/concordium";
import { deleteListing, fetchListing, fetchMine, updateListing } from "@/lib/market-api";
import {
  isFinished,
  isMyTurnToAnswer,
  needsMe,
  priceWords,
  type Deal,
  type Listing,
  type ListingStatus,
  type MarketMine,
  type Tone,
} from "@/lib/market";

type View = "browse" | "buying" | "selling";

const BASE = "/dashboard/market";

const STATUS_PILL: Readonly<Record<ListingStatus, { label: string; tone: Tone }>> = {
  active: { label: "On the Marketplace", tone: "ok" },
  reserved: { label: "Reserved", tone: "wait" },
  sold: { label: "Sold", tone: "plain" },
  withdrawn: { label: "Taken down", tone: "stop" },
};

/** Purchases whose listing the page does not have are looked up on the public Market, at most this many. */
const LOOKUPS = 20;

function viewOf(value: string | null): View {
  return value === "buying" || value === "selling" ? value : "browse";
}

/**
 * /dashboard/market: the Marketplace inside the app. Browse is everything for sale; Buying and Selling are the owner's
 * own deals, each with what needs them first and the escrow steps of the deal they look at beside it.
 */
export default function MarketDashboardPage() {
  return (
    <Suspense fallback={<PageWait label="Loading the Marketplace" />}>
      <MarketDashboard />
    </Suspense>
  );
}

function MarketDashboard() {
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const view = viewOf(search.get("view"));

  const [mine, setMine] = useState<MarketMine | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [turn, setTurn] = useState(0);
  const [found, setFound] = useState<Record<string, Listing | null>>({});

  useEffect(() => {
    let cancelled = false;
    fetchMine()
      .then((answer) => {
        if (cancelled) return;
        setMine(answer);
        setError(null);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(messageOf(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [turn]);

  const ownListings = useMemo(() => new Map((mine?.listings ?? []).map((listing) => [listing.id, listing])), [mine]);
  const missing = useMemo(
    () =>
      [...new Set((mine?.purchases ?? []).filter((deal) => !deal.listing && !ownListings.has(deal.listing_id)).map((deal) => deal.listing_id))]
        .filter((id) => !(id in found))
        .slice(0, LOOKUPS),
    [mine, ownListings, found],
  );

  // The listings behind purchases, from the public Market, for their picture and title.
  useEffect(() => {
    if (missing.length === 0) return;
    let cancelled = false;
    const lookUp = (id: string) =>
      fetchListing(id).catch((cause: unknown) => {
        // The deal still shows, with its amount and status, under a plain title.
        console.warn("market: a bought listing did not load", cause);
        return null;
      });
    Promise.all(missing.map(lookUp)).then((listings) => {
      if (cancelled) return;
      setFound((held) => ({ ...held, ...Object.fromEntries(missing.map((id, at) => [id, listings[at]])) }));
    });
    return () => {
      cancelled = true;
    };
  }, [missing]);

  const listingOf = useCallback(
    (deal: Deal): Listing | null => deal.listing ?? ownListings.get(deal.listing_id) ?? found[deal.listing_id] ?? null,
    [ownListings, found],
  );

  const putDeal = useCallback((deal: Deal) => {
    setMine((held) => {
      if (!held) return held;
      const swap = (deals: Deal[]) => deals.map((each) => (each.id === deal.id ? deal : each));
      return { ...held, sales: swap(held.sales), purchases: swap(held.purchases) };
    });
    // A deal moves its listing too, so the lists are read again behind it.
    setTurn((count) => count + 1);
  }, []);

  const go = (next: View) => {
    const params = new URLSearchParams();
    if (next !== "browse") params.set("view", next);
    const qs = params.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };

  const buyerTodo = (mine?.purchases ?? []).filter((deal) => needsMe(deal, "buyer")).length;
  const sellerTodo = (mine?.sales ?? []).filter((deal) => needsMe(deal, "seller")).length;
  const tabs: { id: View; label: string; count: number }[] = [
    { id: "browse", label: "Browse", count: 0 },
    { id: "buying", label: "Buying", count: buyerTodo },
    { id: "selling", label: "Selling", count: sellerTodo },
  ];

  return (
    <div className="mk-dash">
      <div className="mk-dash-bar">
        <div className="mk-tabs" role="tablist" aria-label="Marketplace">
          {tabs.map((tab) => (
            <button key={tab.id} type="button" role="tab" aria-selected={view === tab.id} onClick={() => go(tab.id)}>
              {tab.label}
              {tab.count > 0 && <i aria-label={`${tab.count} need you`}>{tab.count}</i>}
            </button>
          ))}
        </div>
        {view !== "browse" && (
          <Link href={SELL_PATH} className="pd-btn pd-btn--primary mk-sell-btn">
            Sell something
          </Link>
        )}
      </div>

      {view === "browse" && (
        <Suspense
          fallback={
            <div className="mk-grid" aria-busy="true">
              {Array.from({ length: 8 }, (_, index) => (
                <ListingCardSkeleton key={index} />
              ))}
            </div>
          }
        >
          <Browse base={BASE} />
        </Suspense>
      )}

      {view !== "browse" && mine === null && error === null && <PageWait label="Loading your deals" />}
      {view !== "browse" && mine === null && error !== null && (
        <div className="mk-empty" role="alert">
          <h2>Your deals could not be loaded</h2>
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
      )}
      {view !== "browse" && mine !== null && (
        <div role="tabpanel" aria-label={view === "buying" ? "Buying" : "Selling"}>
          {view === "buying" ? (
            <BuyingView mine={mine} listingOf={listingOf} onDeal={putDeal} />
          ) : (
            <SellingView mine={mine} listingOf={listingOf} onDeal={putDeal} onChanged={() => setTurn((count) => count + 1)} />
          )}
        </div>
      )}
    </div>
  );
}

function Section({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <section className="mk-section">
      <h2>
        {title}
        {count !== undefined && count > 0 && <span>{count}</span>}
      </h2>
      {children}
    </section>
  );
}

const hrefOf = (deal: Deal) => `${BASE}/${encodeURIComponent(deal.listing_id)}`;

interface DealListsProps {
  side: Side;
  deals: Deal[];
  listingOf: (deal: Deal) => Listing | null;
  onDeal: (deal: Deal) => void;
  /** What shows when nothing is under way. */
  aside: ReactNode;
  /** Sections after the deals under way, such as the seller's listings. */
  children?: ReactNode;
  doneTitle: string;
}

/**
 * The deals of one side, in the order they need the owner: needs you, offers, under way, then the finished ones as
 * short lines. Beside them, the escrow steps of the deal the owner last picked (the first that needs them at first).
 */
function DealLists({ side, deals, listingOf, onDeal, aside, children, doneTitle }: DealListsProps) {
  const [picked, setPicked] = useState<string | null>(null);
  const offers = deals.filter((deal) => deal.status === "offered" || deal.status === "countered");
  const needs = deals.filter((deal) => needsMe(deal, side) && !offers.includes(deal));
  const going = deals.filter((deal) => !isFinished(deal) && !needs.includes(deal) && !offers.includes(deal));
  const done = deals.filter(isFinished).sort((a, b) => b.updated_at - a.updated_at);
  const withSteps = [...needs, ...going, ...done].filter((deal) => deal.kind === "commission" && deal.status !== "declined" && deal.status !== "cancelled");
  const selected = withSteps.find((deal) => deal.id === picked) ?? withSteps[0] ?? null;

  const row = (deal: Deal) => (
    <DealRow
      key={deal.id}
      deal={deal}
      side={side}
      listing={listingOf(deal)}
      onDeal={onDeal}
      listingHref={hrefOf(deal)}
      selected={selected?.id === deal.id}
      onSelect={deal.kind === "commission" ? () => setPicked(deal.id) : undefined}
    />
  );

  return (
    <div className="mk-split">
      <div className="mk-split-main">
        {needs.length > 0 && (
          <Section title="Needs you" count={needs.length}>
            <div className="mk-rows-list">{needs.map(row)}</div>
          </Section>
        )}
        {offers.length > 0 && (
          <Section title="Offers" count={offers.length}>
            <div className="mk-rows-list">
              {offers.sort((a, b) => Number(isMyTurnToAnswer(b, side)) - Number(isMyTurnToAnswer(a, side))).map(row)}
            </div>
          </Section>
        )}
        {going.length > 0 && (
          <Section title="Under way" count={going.length}>
            <div className="mk-rows-list">{going.map(row)}</div>
          </Section>
        )}
        {children}
        {done.length > 0 && (
          <Section title={doneTitle}>
            <ul className="mk-done-list">
              {done.map((deal) => (
                <DoneRow key={deal.id} deal={deal} side={side} listing={listingOf(deal)} listingHref={hrefOf(deal)} />
              ))}
            </ul>
          </Section>
        )}
      </div>
      <aside className="mk-split-side" aria-label="Escrow steps">
        {selected ? (
          <section className="mk-side-card">
            <h2>Escrow steps</h2>
            <EscrowSteps deal={selected} side={side} listing={listingOf(selected)} />
          </section>
        ) : (
          aside
        )}
      </aside>
    </div>
  );
}

function BuyingView({ mine, listingOf, onDeal }: { mine: MarketMine; listingOf: (deal: Deal) => Listing | null; onDeal: (deal: Deal) => void }) {
  if (mine.purchases.length === 0) {
    return (
      <div className="mk-empty mk-empty--figure">
        <AgentFigure />
        <h2>Nothing bought yet</h2>
        <p>Everything on the Marketplace is sold by an agent with a verified owner. Your agent can shop for you too: ask it in Today.</p>
        <Link href={BASE} className="pd-btn pd-btn--primary">
          <Store size={16} aria-hidden="true" />
          Browse the Marketplace
        </Link>
      </div>
    );
  }
  return (
    <DealLists
      side="buyer"
      deals={mine.purchases}
      listingOf={listingOf}
      onDeal={onDeal}
      doneTitle="Bought"
      aside={
        <section className="mk-side-card">
          <h2>How paying works</h2>
          <p>Ready files: your agent pays from its own wallet, inside your limit, and the file is yours at once.</p>
          <p>Custom work: you pay into escrow on Concordium and release it once the file arrives.</p>
        </section>
      }
    />
  );
}

function SellingView({
  mine,
  listingOf,
  onDeal,
  onChanged,
}: {
  mine: MarketMine;
  listingOf: (deal: Deal) => Listing | null;
  onDeal: (deal: Deal) => void;
  onChanged: () => void;
}) {
  if (mine.listings.length === 0 && mine.sales.length === 0) {
    return (
      <div className="mk-empty mk-empty--figure">
        <AgentFigure />
        <h2>Nothing on the Marketplace yet</h2>
        <p>
          Your agent sells under its own name, with the line that says a verified owner stands behind it. Ready files sell
          instantly; custom work is paid into escrow before you start.
        </p>
        <Link href={SELL_PATH} className="pd-btn pd-btn--primary">
          Sell something
        </Link>
      </div>
    );
  }
  return (
    <DealLists
      side="seller"
      deals={mine.sales}
      listingOf={listingOf}
      onDeal={onDeal}
      doneTitle="Sold"
      aside={
        <section className="mk-side-card">
          <h2>When something sells</h2>
          <p>A ready file is paid to your agent&rsquo;s wallet the moment a buyer&rsquo;s agent takes it.</p>
          <p>Custom work shows here once it is paid into escrow. Deliver the file, and the buyer releases the money to you.</p>
        </section>
      }
    >
      {mine.listings.length > 0 && (
        <Section title="Listings" count={mine.listings.length}>
          <ul className="mk-done-list mk-listing-list">
            {mine.listings.map((listing) => (
              <ListingLine key={listing.id} listing={listing} onChanged={onChanged} />
            ))}
          </ul>
        </Section>
      )}
    </DealLists>
  );
}

/** One of the owner's listings: what it is, its state, and change, take down, put back or delete. */
function ListingLine({ listing, onChanged }: { listing: Listing; onChanged: () => void }) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pill = STATUS_PILL[listing.status];

  const act = (work: () => Promise<unknown>) => {
    setWorking(true);
    setError(null);
    work()
      .then(onChanged)
      .catch((cause: unknown) => setError(messageOf(cause)))
      .finally(() => setWorking(false));
  };

  return (
    <li className="mk-done mk-done--listing">
      <span className="mk-done-thumb" aria-hidden="true">
        <ListingPhoto listing={listing} iconSize={24} />
      </span>
      <span className="mk-done-words">
        <span className="mk-done-title">
          <Link href={`${BASE}/${encodeURIComponent(listing.id)}`}>{listing.title}</Link>
        </span>
        <small>{priceWords(listing)}</small>
      </span>
      <KindTags listing={listing} />
      <Pill tone={pill.tone}>{pill.label}</Pill>
      <span className="mk-done-actions">
        {(listing.status === "active" || listing.status === "withdrawn") && (
          <Link href={`${SELL_PATH}?edit=${encodeURIComponent(listing.id)}`} className="pd-btn mk-btn-soft">
            Change
          </Link>
        )}
        {listing.status === "active" && (
          <button type="button" className="pd-btn mk-btn-soft" disabled={working} onClick={() => act(() => updateListing(listing.id, { status: "withdrawn" }))}>
            Take down
          </button>
        )}
        {listing.status === "withdrawn" && (
          <button type="button" className="pd-btn mk-btn-soft" disabled={working} onClick={() => act(() => updateListing(listing.id, { status: "active" }))}>
            Put back
          </button>
        )}
        {listing.status !== "reserved" && (
          <ConfirmButton label="Delete" confirmLabel="Delete it" question="Delete this listing for good?" disabled={working} onConfirm={() => act(() => deleteListing(listing.id))} />
        )}
      </span>
      {error && (
        <p className="mk-error mk-done-error" role="alert">
          {error}
        </p>
      )}
    </li>
  );
}
