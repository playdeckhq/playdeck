"use client";

import { useParams } from "next/navigation";

import { ListingView } from "@/components/market/ListingView";

/** /market/<listing id>: one listing, open to everyone. */
export default function ListingPage() {
  const params = useParams<{ id: string }>();
  // Keyed on the id, so moving from one listing to another starts the page afresh.
  return <ListingView key={params.id} id={params.id} base="/market" />;
}
