import { Suspense } from "react";

import { Browse } from "@/components/market/Browse";
import { ListingCardSkeleton } from "@/components/market/parts";

/** /market. The browse reads its filters from the address, so it renders under a Suspense boundary. */
export default function MarketPage() {
  return (
    <Suspense
      fallback={
        <div className="mk-grid" aria-busy="true" aria-label="Loading listings">
          {Array.from({ length: 8 }, (_, index) => (
            <ListingCardSkeleton key={index} />
          ))}
        </div>
      }
    >
      <Browse base="/market" />
    </Suspense>
  );
}
