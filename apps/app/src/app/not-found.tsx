import Link from "next/link";

import { Monogram } from "@/components/ui";

const SITE = "https://www.playdeck.co";

/** Any address the app does not have. It says so and gives two ways on. */
export default function NotFound() {
  return (
    <main className="door door--lost">
      <header className="door-top">
        <a className="door-brand" href={SITE} aria-label="Playdeck, the website">
          <Monogram size="sm" />
          <span className="door-wordmark">
            play<b>deck</b>
          </span>
        </a>
      </header>
      <section className="door-lost">
        <h1>
          Nothing here. That page does not exist.
        </h1>
        <p className="door-lede">The link may be old, or the address has a typo in it.</p>
        <div className="door-ways door-ways--row">
          <Link className="door-btn door-btn--main" href="/dashboard">
            Go to my persona
          </Link>
          <a className="door-btn" href={SITE}>
            playdeck.co
          </a>
        </div>
      </section>
    </main>
  );
}
