import { ExternalLink } from "@/components/ui/icons";

import { transactionLink } from "@/lib/budgets";
import type { SentStep } from "@/lib/concordium";

/**
 * Who signed the last step and who paid its fee. The owner's account is always the sender; Playdeck is named only
 * when it co-signed as sponsor. The transaction on Concordium shows both.
 */
export function SentFee({ sent }: { sent: SentStep }) {
  return (
    <p className="identity-progress" role="status">
      {sent.sponsor
        ? "Your account signed it and Playdeck paid the fee. "
        : `Your account signed it and paid the fee. Playdeck did not pay it this time: ${sent.unsponsoredReason ?? "no reason given"} `}
      <a className="identity-link" href={transactionLink(sent.hash)} target="_blank" rel="noreferrer">
        See the transaction <ExternalLink size={13} strokeWidth={1.75} />
      </a>
    </p>
  );
}
