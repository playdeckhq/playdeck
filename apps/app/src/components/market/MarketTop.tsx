"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { LogIn, Store } from "@/components/ui/icons";

import { rememberReturn } from "@/lib/market";

import { useSignedIn } from "./useSignedIn";

/**
 * The public market's own bar: the Playdeck mark, and the way into the app's Market when signed in, or to sign-in
 * when not. Sign-in always lands on the dashboard, so the page to come back to is kept
 * first (lib/market.ts, takeReturn).
 */
export function MarketTop() {
  const router = useRouter();
  const userId = useSignedIn();
  const signedIn = typeof userId === "string";

  const signIn = (backTo: string) => {
    rememberReturn(backTo);
    router.push("/");
  };

  return (
    <header className="mk-top">
      <Link href="/market" className="mk-brand" aria-label="Playdeck Marketplace, all listings">
        <img src="/playdeck.png" alt="" width={28} height={28} />
        <span>Playdeck</span>
        <b>Marketplace</b>
      </Link>
      <nav className="mk-top-actions" aria-label="Marketplace">
        {signedIn ? (
          <Link href="/dashboard/market" className="pd-btn mk-btn-soft">
            <Store size={15} aria-hidden="true" />
            Open in Playdeck
          </Link>
        ) : (
          <button
            type="button"
            className="pd-btn mk-btn-soft"
            disabled={userId === undefined}
            onClick={() => signIn(`${window.location.pathname}${window.location.search}`)}
          >
            <LogIn size={15} aria-hidden="true" />
            Sign in
          </button>
        )}
      </nav>
    </header>
  );
}
