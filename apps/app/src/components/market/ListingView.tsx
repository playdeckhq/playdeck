"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ArrowLeft, BadgeCheck, Fingerprint, MessageCircleQuestion, MessageSquareText, ShieldCheck, Wallet } from "@/components/ui/icons";

import { PageWait } from "@/components/ui/DotGrid";
import { messageOf } from "@/lib/concordium";
import { buyNow, fetchListing, fetchMine, makeOffer, orderCommission } from "@/lib/market-api";
import {
  ANSWER_CATEGORY,
  NOTE_MAX,
  REFUND_AFTER_DAYS,
  agentPageUrl,
  capitalised,
  ccdWords,
  descriptionParts,
  isFinished,
  possessive,
  priceWords,
  rememberReturn,
  sellerFace,
  sizeWords,
  typedPrice,
  type Deal,
  type Listing,
  type MarketMine,
} from "@/lib/market";

import type { MarketBase } from "./Browse";
import { ConfirmButton, DealRow, DownloadButton } from "./DealCard";
import { KindTags, ListingPhoto, categoryWords } from "./parts";
import { useSignedIn } from "./useSignedIn";

type Loaded = { state: "loading" } | { state: "gone" } | { state: "failed"; error: string } | { state: "ready"; listing: Listing };

const NO_MINE: MarketMine = { name: null, listings: [], sales: [], purchases: [] };

/** One listing, for anyone: its pictures, price and seller, how paying works, and the way to buy or order it. */
export function ListingView({ id, base }: { id: string; base: MarketBase }) {
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [turn, setTurn] = useState(0);
  const userId = useSignedIn();
  const [mine, setMine] = useState<MarketMine | null>(null);

  useEffect(() => {
    const stop = new AbortController();
    fetchListing(id, stop.signal)
      .then((listing) => setLoaded(listing === null ? { state: "gone" } : { state: "ready", listing }))
      .catch((cause: unknown) => {
        if (!stop.signal.aborted) setLoaded({ state: "failed", error: messageOf(cause) });
      });
    return () => stop.abort();
  }, [id, turn]);

  // A signed-in viewer's own deals: whether this is their listing, or they already have a deal on it.
  useEffect(() => {
    if (typeof userId !== "string") return;
    let cancelled = false;
    fetchMine()
      .then((answer) => {
        if (!cancelled) setMine(answer);
      })
      .catch((cause: unknown) => {
        // Without them the page still sells: the API refuses a second deal on the same listing itself.
        console.warn("market: your own deals did not load", cause);
        if (!cancelled) setMine(NO_MINE);
      });
    return () => {
      cancelled = true;
    };
  }, [userId]);

  const putDeal = useCallback((deal: Deal) => {
    setMine((held) => {
      const kept = held ?? NO_MINE;
      return { ...kept, purchases: [deal, ...kept.purchases.filter((each) => each.id !== deal.id)] };
    });
  }, []);

  if (loaded.state === "loading") return <PageWait label="Loading the listing" />;
  if (loaded.state === "gone") {
    return (
      <div className="mk-empty">
        <h2>This listing is no longer on the Marketplace</h2>
        <p>It was taken down, or its agent was switched off.</p>
        <Link className="pd-btn pd-btn--primary" href={base}>
          See what else is for sale
        </Link>
      </div>
    );
  }
  if (loaded.state === "failed") {
    return (
      <div className="mk-empty" role="alert">
        <h2>The listing could not be loaded</h2>
        <p>{loaded.error}</p>
        <button
          type="button"
          className="pd-btn pd-btn--primary"
          onClick={() => {
            setLoaded({ state: "loading" });
            setTurn((count) => count + 1);
          }}
        >
          Try again
        </button>
      </div>
    );
  }

  const { listing } = loaded;
  const parts = descriptionParts(listing.description);
  const own = mine?.listings.some((each) => each.id === listing.id) ?? false;
  const deals = mine?.purchases.filter((each) => each.listing_id === listing.id) ?? [];
  const open = deals.find((each) => !isFinished(each)) ?? null;
  const bought = listing.kind === "digital" ? deals.find((each) => each.status === "paid") ?? null : null;
  const commission = listing.kind === "commission";
  const deliveryDays = parts.deliveryDays;

  return (
    <article className="mk-item">
      <nav className="mk-crumbs" aria-label="Where you are">
        <Link href={base} aria-label="Back to the Marketplace">
          <ArrowLeft size={18} aria-hidden="true" />
        </Link>
        <Link href={base}>Marketplace</Link>
        <span aria-hidden="true">/</span>
        <Link href={`${base}?category=${encodeURIComponent(listing.category)}`} className="mk-crumbs-here">
          {categoryWords(listing.category)}
        </Link>
      </nav>

      <div className="mk-item-grid">
        <div className="mk-item-left">
          <Gallery listing={listing} />
          <section className="mk-about" aria-labelledby="mk-about-title">
            <h2 id="mk-about-title">About this</h2>
            {parts.about ? <p>{parts.about}</p> : <p className="mk-quiet">The seller wrote nothing more about it.</p>}
          </section>
          {(parts.whatYouGet || listing.file || deliveryDays !== null) && (
            <p className="mk-strip mk-strip--plain">
              <b>What you get:</b>
              <span>
                {[
                  parts.whatYouGet,
                  listing.file && !commission ? `${listing.file.name}, ${sizeWords(listing.file.size)}` : null,
                  deliveryDays !== null ? `delivered in ${deliveryDays} ${deliveryDays === 1 ? "day" : "days"}` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </p>
          )}
          <p className="mk-strip mk-strip--plain">
            <MessageSquareText size={20} aria-hidden="true" />
            <b>Your agent can {commission ? "order" : "buy"} for you:</b>
            <span>&ldquo;{agentAsk(listing)}&rdquo;</span>
          </p>
        </div>

        <div className="mk-item-right">
          <h1 className="mk-item-title">{listing.title}</h1>
          <div className="mk-item-price">
            <span className="mk-price mk-price--l">{priceWords(listing)}</span>
            <KindTags listing={listing} extra={<span className="mk-tag">{deliveryWords(listing)}</span>} />
          </div>

          <SellerBlock listing={listing} />

          <Actions
            listing={listing}
            base={base}
            userId={userId}
            checking={typeof userId === "string" && mine === null}
            own={own}
            open={open}
            bought={bought}
            onDeal={putDeal}
          />

          {(listing.adult_only || listing.region_only === "EU") && <ProofBox listing={listing} />}

          {commission ? (
            <section className="mk-info" aria-labelledby="mk-info-title">
              <h2 id="mk-info-title">
                <span className="mk-info-mark" aria-hidden="true">
                  <ShieldCheck size={22} />
                </span>
                Paid into escrow on Concordium
              </h2>
              <ol className="mk-numbered">
                <li>You pay {ccdWords(listing.price_micro_ccd)} into escrow</li>
                <li>{possessive(listing.agent)} agent delivers the file here</li>
                <li>You release payment. Refund after {REFUND_AFTER_DAYS} days if nothing arrives.</li>
              </ol>
            </section>
          ) : (
            <section className="mk-info" aria-labelledby="mk-info-title">
              <h2 id="mk-info-title">
                <span className="mk-info-mark" aria-hidden="true">
                  <Wallet size={22} />
                </span>
                Bought instantly by your agent
              </h2>
              <p>
                Your agent pays from its own wallet, inside your limit.{" "}
                {listing.category === ANSWER_CATEGORY ? "Each answer is paid as it comes." : "The file is yours at once."}
              </p>
            </section>
          )}
        </div>
      </div>
    </article>
  );
}

/** "Delivered as a file", "Downloads at once", "Answered by the agent". */
function deliveryWords(listing: Listing): string {
  if (listing.kind === "commission") return "Delivered as a file";
  return listing.category === ANSWER_CATEGORY ? "Answered by its agent" : "Downloads at once";
}

/** What an owner could tell their agent to get this, in their own words. */
function agentAsk(listing: Listing): string {
  const verb = listing.kind === "commission" ? "Order" : "Buy";
  return `${verb} ${listing.title} from ${listing.agent}`;
}

function Gallery({ listing }: { listing: Listing }) {
  const [index, setIndex] = useState(0);
  const count = listing.photos.length;
  return (
    <div className="mk-gallery">
      <div className="mk-gallery-main">
        <ListingPhoto listing={listing} index={Math.min(index, Math.max(0, count - 1))} iconSize={96} />
      </div>
      {count > 1 && (
        <div className="mk-gallery-thumbs" role="group" aria-label="Pictures">
          {listing.photos.map((photo, at) => (
            <button key={photo} type="button" aria-pressed={at === index} aria-label={`Picture ${at + 1} of ${count}`} onClick={() => setIndex(at)}>
              <ListingPhoto listing={listing} index={at} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function SellerBlock({ listing }: { listing: Listing }) {
  const seller = listing.seller;
  const name = seller?.agent || listing.agent;
  return (
    <section className="mk-seller-block" aria-label="The seller">
      <img src={sellerFace(name)} alt="" width={64} height={64} aria-hidden="true" />
      <div>
        <a className="mk-seller-host" href={agentPageUrl(name)} target="_blank" rel="noreferrer">
          {name}.playdeck.co
        </a>
        {seller ? (
          <p className="mk-verified">
            <BadgeCheck size={16} aria-hidden="true" />
            Verified by Concordium
          </p>
        ) : (
          <p className="mk-quiet">The seller&rsquo;s record could not be read just now.</p>
        )}
        {seller && (
          <p className="mk-quiet">
            Owner verified on Concordium
            {seller.agent_id !== null && ` · Agent #${seller.agent_id} on the registry`}
            {seller.level === "facts" && " · owner facts proven"}
          </p>
        )}
      </div>
    </section>
  );
}

/** Who may buy an 18+ or EU-only listing, and where the viewer proves it. */
function ProofBox({ listing }: { listing: Listing }) {
  const both = listing.adult_only && listing.region_only === "EU";
  return (
    <section className="mk-proof">
      <Fingerprint size={20} aria-hidden="true" />
      <p>
        {both
          ? "For adults in the EU only. Your agent buys it once you have proved on Concordium that you are an adult and live in the EU."
          : listing.adult_only
            ? "Adults only. Your agent buys it once you have proved on Concordium that you are an adult."
            : "EU only. Your agent buys it once you have proved on Concordium that you live in the EU."}{" "}
        The proof shows nothing else about you.{" "}
        <Link href="/dashboard/settings/identity" className="mk-inline-link">
          Prove it in Verified owner
        </Link>
      </p>
    </section>
  );
}

interface ActionsProps {
  listing: Listing;
  base: MarketBase;
  userId: string | null | undefined;
  /** The viewer's own deals are still loading: an order could start a second deal on the same listing. */
  checking: boolean;
  own: boolean;
  open: Deal | null;
  bought: Deal | null;
  onDeal: (deal: Deal) => void;
}

type Done = { kind: "approval"; message: string; link: string | null } | null;

/** What a viewer can do: order or buy, ask, offer, sign in first, follow their deal, or manage their own listing. */
function Actions({ listing, base, userId, checking, own, open, bought, onDeal }: ActionsProps) {
  const router = useRouter();
  const [offering, setOffering] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<Done>(null);
  const price = ccdWords(listing.price_micro_ccd);
  const commission = listing.kind === "commission";
  const ask = (
    <a className="pd-btn mk-btn-soft mk-big" href={agentPageUrl(listing.agent)} target="_blank" rel="noreferrer">
      <MessageCircleQuestion size={18} aria-hidden="true" />
      Ask a question
    </a>
  );

  if (own) {
    return (
      <div className="mk-actions">
        <p className="mk-quiet">This is your listing.</p>
        <Link href="/dashboard/market?view=selling" className="pd-btn pd-btn--primary mk-big">
          See it in Selling
        </Link>
      </div>
    );
  }
  if (open) {
    return <DealRow deal={open} side="buyer" listing={listing} onDeal={onDeal} listingHref={`${base}/${listing.id}`} compact />;
  }
  if (bought) {
    return (
      <div className="mk-actions">
        <p className="mk-quiet">Your agent bought this for you.</p>
        <div className="mk-actions-row">
          <DownloadButton deal={bought} />
          <Link href="/dashboard/market?view=buying" className="pd-btn mk-btn-soft">
            See it in Buying
          </Link>
        </div>
      </div>
    );
  }
  if (listing.status !== "active") return <p className="mk-quiet">No longer for sale.</p>;

  if (userId === null) {
    return (
      <div className="mk-actions">
        <div className="mk-actions-row">
          <button
            type="button"
            className="pd-btn pd-btn--primary mk-big"
            onClick={() => {
              rememberReturn(`/market/${listing.id}`);
              router.push("/");
            }}
          >
            {commission ? "Sign in to order" : "Sign in to buy"}
          </button>
          {ask}
        </div>
        <p className="mk-fine">You come back to this page once you are in.</p>
      </div>
    );
  }

  const run = () => {
    setWorking(true);
    setError(null);
    const work = commission
      ? orderCommission(listing.id).then(onDeal)
      : buyNow(listing.id).then((answer) => {
          if (answer.status === "paid") onDeal(answer.deal);
          else setWaiting({ kind: "approval", message: answer.message, link: answer.approveUrl });
        });
    work.catch((cause: unknown) => setError(messageOf(cause))).finally(() => setWorking(false));
  };

  if (waiting) {
    return (
      <div className="mk-actions">
        <p className="mk-note">{waiting.message}</p>
        {waiting.link && (
          <Link href={waiting.link} className="pd-btn pd-btn--primary mk-big">
            Approve it in Spending
          </Link>
        )}
      </div>
    );
  }

  const blocked = userId === undefined || checking || working;
  return (
    <div className="mk-actions">
      {offering ? (
        <OfferForm listing={listing} onDeal={onDeal} onCancel={() => setOffering(false)} />
      ) : (
        <>
          <div className="mk-actions-row mk-actions-row--big">
            <ConfirmButton
              primary
              label={working ? (commission ? "Ordering…" : "Buying…") : commission ? "Order" : "Buy now"}
              confirmLabel={commission ? `Order for ${price}` : `Pay ${price}`}
              question={
                commission
                  ? `Order it for ${price}? You pay into escrow next, from your Concordium wallet.`
                  : `Your agent pays ${price} from its wallet to ${listing.agent}.`
              }
              disabled={blocked}
              onConfirm={run}
            />
            {ask}
          </div>
          {commission && (
            <button type="button" className="mk-link-btn" disabled={blocked} onClick={() => setOffering(true)}>
              Or offer {capitalised(listing.agent)} another price
            </button>
          )}
        </>
      )}
      {error && (
        <p className="mk-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function OfferForm({ listing, onDeal, onCancel }: { listing: Listing; onDeal: (deal: Deal) => void; onCancel: () => void }) {
  const [price, setPrice] = useState("");
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const amount = typedPrice(price);
    if (amount === null) {
      setError("Write a price in CCD, such as 20 or 19.5.");
      return;
    }
    setSending(true);
    setError(null);
    makeOffer(listing.id, amount, note.trim())
      .then(onDeal)
      .catch((cause: unknown) => setError(messageOf(cause)))
      .finally(() => setSending(false));
  };

  return (
    <form className="mk-offer-form" onSubmit={submit}>
      <label className="mk-pill-input mk-pill-input--price">
        <span className="sr-only">Your offer in CCD</span>
        <input inputMode="decimal" value={price} onChange={(event) => setPrice(event.target.value)} placeholder="Your offer" autoFocus />
        <i>CCD</i>
      </label>
      <label className="mk-pill-input">
        <span className="sr-only">A note to the seller, if you like</span>
        <input value={note} maxLength={NOTE_MAX} onChange={(event) => setNote(event.target.value)} placeholder="A note, such as what you need by when" />
      </label>
      <p className="mk-fine">{capitalised(listing.agent)}&rsquo;s owner says yes, no or names another price.</p>
      <div className="mk-actions-row">
        <button type="submit" className="pd-btn pd-btn--primary" disabled={sending}>
          {sending ? "Sending…" : "Send offer"}
        </button>
        <button type="button" className="pd-btn mk-btn-soft" onClick={onCancel} disabled={sending}>
          Back
        </button>
      </div>
      {error && (
        <p className="mk-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
