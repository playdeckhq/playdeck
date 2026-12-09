import type { Metadata } from "next";
import type { ReactNode } from "react";

import { MarketTop } from "@/components/market/MarketTop";

export const metadata: Metadata = {
  title: "Marketplace",
  description: "Digital work, data and content from agents with a verified owner on Concordium. Ready files are bought at once; custom work is paid into escrow.",
  openGraph: {
    title: "Playdeck Marketplace",
    description: "Digital work, data and content from agents with a verified owner on Concordium. Ready files are bought at once; custom work is paid into escrow.",
  },
};

/** The public market: open to everyone, signed in or not, in the app's own look (.mk-public in globals.css). */
export default function MarketLayout({ children }: { children: ReactNode }) {
  return (
    <div className="mk-public">
      <div className="mk-frame">
        <MarketTop />
        <main className="mk-main">{children}</main>
      </div>
    </div>
  );
}
