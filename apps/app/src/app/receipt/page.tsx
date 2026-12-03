import type { Metadata } from "next";

import { HashForm } from "./ReceiptCheck";
import { ReceiptIntro, WhatAnAnchorProves } from "./ReceiptParts";

export const metadata: Metadata = {
  title: "Receipt check",
  description: "Check whether a Playdeck receipt is anchored on Concordium. No account needed.",
};

/** /receipt: the field to paste a receipt's hash into, before there is one to check. */
export default function ReceiptPage() {
  return (
    <>
      <ReceiptIntro />
      <HashForm current={null} />
      <WhatAnAnchorProves />
    </>
  );
}
