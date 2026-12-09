"use client";

import { useParams } from "next/navigation";

import { ListingView } from "@/components/market/ListingView";

/** /dashboard/market/<listing id>: one listing, inside the app. */
export default function DashboardListingPage() {
  const params = useParams<{ id: string }>();
  // Keyed on the id, so moving from one listing to another starts the page afresh.
  return <ListingView key={params.id} id={params.id} base="/dashboard/market" />;
}
