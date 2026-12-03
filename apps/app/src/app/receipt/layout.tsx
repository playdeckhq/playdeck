import type { ReactNode } from "react";
import Link from "next/link";

import { Monogram } from "@/components/ui";
import styles from "./receipt.module.css";

/** The frame for /receipt and /receipt/<hash>: the public card's top bar, as /proof wears it. Nothing here needs a sign-in. */
export default function ReceiptLayout({ children }: { children: ReactNode }) {
  return (
    <div className="card-page">
      <main className={styles.col}>
        <header className="card-top">
          <span className="card-brand">
            <Monogram size="sm" />
            <span className="card-wordmark">
              play<b>deck</b>
            </span>
          </span>
          <nav className="prf-toplinks" aria-label="More">
            <Link className="prf-link" href="/proof">
              Proof
            </Link>
          </nav>
        </header>
        {children}
      </main>
    </div>
  );
}
