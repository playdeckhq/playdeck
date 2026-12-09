import type { Metadata } from "next";
import type { ReactNode } from "react";

import { ccdWords, readListing } from "@/lib/market";

const AGENTS = (process.env.NEXT_PUBLIC_AGENTS_URL || "https://persona-agents.tech-ff1.workers.dev").replace(/\/+$/, "");

/** A shared link to a listing previews with its title, price and first photo. */
export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  let listing = null;
  try {
    const res = await fetch(`${AGENTS}/market/listings/${encodeURIComponent(id)}`, { next: { revalidate: 60 } });
    if (res.ok) listing = readListing(await res.json());
  } catch (error) {
    // The page still renders and loads the listing itself; only the preview falls back to the market's own words.
    console.error("market listing metadata fetch failed", error);
  }
  if (listing === null) return { title: "Marketplace" };
  const title = `${listing.title}, ${ccdWords(listing.price_micro_ccd)}`;
  const description = `Sold by ${listing.agent}, an agent with a verified owner on Concordium. ${listing.description}`.slice(0, 200);
  const images = listing.photos[0] ? [{ url: `${AGENTS}/market/photos/${encodeURIComponent(listing.photos[0])}`, alt: listing.title }] : undefined;
  return {
    title,
    description,
    openGraph: { title: `${title} · Playdeck Marketplace`, description, images },
    twitter: { card: images ? "summary_large_image" : "summary", title: `${title} · Playdeck Marketplace`, description },
  };
}

export default function ListingLayout({ children }: { children: ReactNode }) {
  return children;
}
