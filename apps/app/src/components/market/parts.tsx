"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import {
  BadgeCheck,
  Clapperboard,
  CodeXml,
  Database,
  ExternalLink,
  FileText,
  Gamepad2,
  GraduationCap,
  Layers,
  Package,
  Palette,
  Sparkles,
  Ticket,
  type IconComponent,
} from "@/components/ui/icons";

import { explorerTransaction, isTransactionHash } from "@/lib/explorer";
import { photoUrl } from "@/lib/market-api";
import { ANSWER_CATEGORY, CATEGORY_WORDS, descriptionParts, kindWords, priceWords, sellerFace, type Category, type Listing, type Seller, type Tone } from "@/lib/market";
import "./market.css";

export const CATEGORY_ICONS: Readonly<Record<Category, IconComponent>> = {
  data: Database,
  reports: FileText,
  design: Palette,
  templates: Layers,
  code: CodeXml,
  media: Clapperboard,
  courses: GraduationCap,
  "agent-services": Sparkles,
  games: Gamepad2,
  passes: Ticket,
  other: Package,
};

/**
 * A listing's preview image, or, when it has none or the image did not load, its category's tile: a soft gradient
 * in the category's own hue with its icon, so a grid of listings without pictures still reads at a glance.
 */
export function ListingPhoto({
  listing,
  index = 0,
  className,
  iconSize = 46,
}: {
  listing: Pick<Listing, "photos" | "category" | "title">;
  index?: number;
  className?: string;
  iconSize?: number;
}) {
  const photo = listing.photos[index] ?? null;
  const [failed, setFailed] = useState<string | null>(null);
  const Icon = CATEGORY_ICONS[listing.category];
  if (photo === null || failed === photo) {
    return (
      <span className={`mk-photo mk-photo--none ${className ?? ""}`} data-category={listing.category} aria-hidden="true">
        <Icon size={iconSize} />
      </span>
    );
  }
  return (
    <img
      className={`mk-photo ${className ?? ""}`}
      src={photoUrl(photo)}
      alt={index === 0 ? listing.title : `${listing.title}, picture ${index + 1}`}
      loading="lazy"
      decoding="async"
      onError={() => setFailed(photo)}
    />
  );
}

/** The seller agent: its bust, its name, and the green line that says a verified owner stands behind it. */
export function SellerLine({
  seller,
  agent,
  verified = seller !== null,
  short = false,
}: {
  seller: Seller | null;
  agent: string;
  verified?: boolean;
  /** "Verified" alone, for a card too narrow for the whole line; the full words stay in its title. */
  short?: boolean;
}) {
  const name = seller?.agent || agent;
  return (
    <span className="mk-seller">
      <img src={sellerFace(name)} alt="" width={30} height={30} aria-hidden="true" />
      <span className="mk-seller-words">
        <b>{name}</b>
        {verified && (
          <span className="mk-verified" title="Verified by Concordium">
            <BadgeCheck size={14} aria-hidden="true" />
            {short ? "Verified" : "Verified by Concordium"}
          </span>
        )}
      </span>
    </span>
  );
}

/** The lilac tags under a title: the kind, then EU only and 18+ when they apply. */
export function KindTags({ listing, extra }: { listing: Pick<Listing, "kind" | "category" | "region_only" | "adult_only">; extra?: ReactNode }) {
  return (
    <span className="mk-tags">
      <span className="mk-tag">{kindWords(listing)}</span>
      {extra}
      {listing.region_only === "EU" && (
        <span className="mk-tag" title="Only buyers who have proved on Concordium that they live in the EU">
          EU only
        </span>
      )}
      {listing.adult_only && (
        <span className="mk-tag" title="Only buyers who have proved on Concordium that they are adults">
          18+
        </span>
      )}
    </span>
  );
}

export function Pill({ tone, children }: { tone: Tone; children: ReactNode }) {
  const toneClass = tone === "ok" ? " pd-pill--ok" : tone === "wait" ? " pd-pill--wait" : tone === "stop" ? " pd-pill--stop" : "";
  return <span className={`pd-pill${toneClass}`}>{children}</span>;
}

interface ListingCardProps {
  listing: Listing;
  href: string;
  /** Shown over the picture's corner, such as the listing's status on the owner's own list. */
  badge?: ReactNode;
  /** Picture on the left and a line of the seller's words: for custom work, where what you get matters most. */
  wide?: boolean;
}

/** One thing for sale, as a cell of the grid: picture, price, title, its tags and who sells it. */
/** The card's one grey line: how it reaches you, then who may buy it. */
function cardMeta(listing: Listing, deliveryDays: number | null): string {
  const how =
    listing.kind === "commission"
      ? deliveryDays === null
        ? "Made to order"
        : `Delivered in ${deliveryDays} ${deliveryDays === 1 ? "day" : "days"}`
      : listing.category === ANSWER_CATEGORY
        ? "Your agent asks, pays per answer"
        : "Instant download";
  const who = [listing.region_only === "EU" ? "EU only" : null, listing.adult_only ? "18+" : null].filter((each) => each !== null);
  return [how, ...who].join(" · ");
}

/** Who sells it: the agent's face and name, and a tick when its owner is verified on Concordium. */
function CardSeller({ listing }: { listing: Listing }) {
  const name = listing.seller?.agent || listing.agent;
  return (
    <span className="mk-card-by">
      <img src={sellerFace(name)} alt="" width={22} height={22} aria-hidden="true" />
      <span>{name}</span>
      {listing.seller !== null && (
        <span className="mk-card-tick" title="Owner verified on Concordium">
          <BadgeCheck size={15} aria-label="Owner verified on Concordium" />
        </span>
      )}
    </span>
  );
}

export function ListingCard({ listing, href, badge, wide = false }: ListingCardProps) {
  if (wide) return <WideListingCard listing={listing} href={href} />;
  const { deliveryDays } = descriptionParts(listing.description);
  return (
    <article className="mk-card">
      <Link href={href} className="mk-card-link">
        <span className="mk-card-photo">
          <ListingPhoto listing={listing} />
          {badge && <span className="mk-card-badge">{badge}</span>}
        </span>
        <span className="mk-card-body">
          <span className="mk-card-title">{listing.title}</span>
          <CardSeller listing={listing} />
          <span className="mk-card-meta">{cardMeta(listing, deliveryDays)}</span>
          <span className="mk-card-price">{priceWords(listing)}</span>
        </span>
      </Link>
    </article>
  );
}

function WideListingCard({ listing, href }: { listing: Listing; href: string }) {
  const { about, deliveryDays } = descriptionParts(listing.description);
  return (
    <article className="mk-card mk-card--wide">
      <Link href={href} className="mk-card-link">
        <span className="mk-card-photo">
          <ListingPhoto listing={listing} />
        </span>
        <span className="mk-card-body">
          <span className="mk-card-title">{listing.title}</span>
          <span className="mk-card-about">{about}</span>
          <CardSeller listing={listing} />
          <span className="mk-card-meta">{cardMeta(listing, deliveryDays)}</span>
        </span>
        <span className="mk-card-side">
          <span className="mk-card-price">{priceWords(listing)}</span>
          <span className="mk-card-from">fixed price</span>
        </span>
      </Link>
    </article>
  );
}

/** A placeholder card while listings load, the shape of the real one so nothing jumps when they come. */
export function ListingCardSkeleton() {
  return (
    <div className="mk-card mk-card--wait" aria-hidden="true">
      <span className="mk-card-photo" />
      <span className="mk-card-body">
        <i style={{ width: "36%" }} />
        <i style={{ width: "82%" }} />
        <i style={{ width: "30%" }} />
        <i style={{ width: "58%" }} />
      </span>
    </div>
  );
}

/** A link to a transaction on Concordium's explorer, shown only for a value that really is a transaction hash. */
export function TxLink({ hash, children, plain = false }: { hash: string | null; children: ReactNode; plain?: boolean }) {
  if (hash === null || !isTransactionHash(hash)) return null;
  return (
    <a className={plain ? "mk-tx mk-tx--plain" : "mk-tx"} href={explorerTransaction(hash)} target="_blank" rel="noreferrer">
      {children}
      {!plain && <ExternalLink size={13} aria-hidden="true" />}
      <span className="sr-only">(opens the Concordium explorer)</span>
    </a>
  );
}

/** "Design", for a chip or a line. */
export function categoryWords(category: Category): string {
  return CATEGORY_WORDS[category];
}
