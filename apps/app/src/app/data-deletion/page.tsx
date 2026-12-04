import Link from "next/link";

import { Monogram } from "@/components/ui";
import { CHAIN_UI } from "@/lib/chainUi";

export const metadata = {
  title: "Delete your data",
  description: "How to delete your Playdeck account and what it holds.",
};

/**
 * /data-deletion: the page app providers ask for, saying how a person removes their data.
 * It says only what the app does today.
 */
export default function DataDeletionPage() {
  return (
    <main className="plain-page pd-look">
      <header>
        <Link href="/" aria-label="Playdeck home">
          <Monogram size="md" />
        </Link>
        <h1>Delete your data</h1>
      </header>
      <article>
        <h2>In the app</h2>
        <p>
          Sign in, open Settings, then You, and choose Delete account. To take one app away from your replica without
          deleting anything else, open the Vault and disconnect it there.
        </p>
        <h2>By email</h2>
        <p>
          If you cannot sign in, write to <a href="mailto:sahil@playdeck.co">sahil@playdeck.co</a> from the address
          your account uses, and it is done by hand.
        </p>
        <h2>What stays, and why</h2>
        <p>
          Deleting your account removes your replica, what it remembers about you, your conversations, the apps you
          connected and your own receipts. Three things stay, because nobody can take them back.
        </p>
        <p>
          The gate&rsquo;s record. Every call an agent made to your replica left a line there: the time, the
          caller&rsquo;s {CHAIN_UI ? "badge" : "id"}, the decision and the id of your account. It holds none of what was said. A line
          cannot be cut out, because each one carries the hash of the one before it.
        </p>
        {CHAIN_UI ? (
          <>
            <p>
              Hashes on Concordium. The newest hash of that record is written to a public chain when the gate starts
              and every hour while it is awake. A hash cannot be removed, and it says nothing about you or about what
              was decided.
            </p>
            <p>
              Your replica&rsquo;s registration on Concordium. Your own Concordium account made it, and only that
              account can revoke it.
            </p>
          </>
        ) : (
          <>
            <p>
              Hashes on a public record. The newest hash of that record is written there when the gate starts and every
              hour while it is awake. A hash cannot be removed, and it says nothing about you or about what was
              decided.
            </p>
            <p>
              Your replica&rsquo;s public registration, if you made one. Your own account made it, and only that account
              can revoke it.
            </p>
          </>
        )}
        <p>
          The <a href="https://www.playdeck.co/privacy">privacy page</a> says what is collected in the first place.
        </p>
      </article>
    </main>
  );
}
