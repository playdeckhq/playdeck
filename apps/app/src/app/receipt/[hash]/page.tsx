import type { Metadata } from "next";

import { isReceiptHash } from "@/lib/receipt-anchor";
import { HashForm, ReceiptCheck } from "../ReceiptCheck";
import { ReceiptIntro, WhatAnAnchorProves } from "../ReceiptParts";

interface PageProps {
  params: Promise<{ hash: string }>;
}

export const metadata: Metadata = {
  title: "Receipt check",
  description: "Check whether a Playdeck receipt is anchored on Concordium. No account needed.",
  // Only someone who was given a receipt holds its hash, so this address stays out of search results and out of the
  // Referer header sent to the explorer it links to.
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/** /receipt/<hash>: whether an anchor on Concordium covers this receipt, asked of the gate from the visitor's browser. */
export default async function ReceiptHashPage({ params }: PageProps) {
  const { hash } = await params;
  // Anything but a receipt hash is refused here, so the gate is never asked about it.
  const isHash = isReceiptHash(hash);

  return (
    <>
      <ReceiptIntro />
      {isHash ? (
        <ReceiptCheck key={hash} hash={hash} />
      ) : (
        <section className="prf-section">
          <p className="prf-lede">That is not a receipt hash. A receipt hash is 64 characters, each 0 to 9 or a to f.</p>
        </section>
      )}
      {/* Keyed by the hash so the field is empty again once its hash has opened here. */}
      <HashForm key={hash} current={isHash ? hash : null} />
      <WhatAnAnchorProves />
    </>
  );
}
