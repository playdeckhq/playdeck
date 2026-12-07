import type { Metadata } from "next";
import Link from "next/link";
import { ChevronLeft } from "@/components/ui/icons";
import { Monogram } from "@/components/ui";
import { Face } from "@/components/ui/Face";
import { normalizeAvatar, type PublicPersona } from "@/app/p/[userId]/utils";
import { CHAIN_UI } from "@/lib/chainUi";
import { VerifyClient } from "./VerifyClient";
import styles from "./verify.module.css";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

interface PageProps {
  params: Promise<{ userId: string }>;
}

interface Heading {
  name: string;
  /** Null when the persona could not be read, so no face is drawn for someone we know nothing about. */
  face: { seed: string; src: string | null } | null;
}

/** The persona's name and face for the heading, or null when there is no persona at this address. */
async function fetchHeading(userId: string): Promise<Heading | null> {
  try {
    // The same request as the public card's, so Next answers both from one fetch.
    const res = await fetch(`${API}/api/persona/${encodeURIComponent(userId)}/public`, { next: { revalidate: 60 } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`the API answered ${res.status}`);
    const persona = (await res.json()) as Partial<PublicPersona>;
    const name = persona.name?.trim() || "This agent";
    // The public card seeds the drawn face the same way, so the persona looks the same on both pages.
    return { name, face: { seed: persona.agent_id || name, src: normalizeAvatar(persona.avatar_url) } };
  } catch (error) {
    // The checks do not depend on the persona's details, so the page still opens with a plain heading.
    console.error("verify page: the agent's details could not be read", error);
    return { name: "This agent", face: null };
  }
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { userId } = await params;
  const heading = await fetchHeading(userId);
  return {
    title: heading ? `Verify ${heading.name}` : "Verify",
    description: CHAIN_UI
      ? "Check an agent's sealed vault, its owner on Concordium, its receipts and its signed card yourself."
      : "Check an agent's sealed vault and its signed card yourself.",
  };
}

export default async function VerifyPage({ params }: PageProps) {
  const { userId } = await params;
  const heading = await fetchHeading(userId);

  return (
    <div className={styles.page}>
      <div className={styles.frame}>
        <header className={styles.top}>
          <span className={styles.brand}>
            <Monogram size="sm" className={styles.mark} />
            <span className={styles.wordmark}>
              play<b>deck</b>
            </span>
          </span>
          {heading && (
            <Link className={styles.back} href={`/p/${userId}`}>
              <ChevronLeft size={16} strokeWidth={2} aria-hidden />
              Back to card
            </Link>
          )}
        </header>

        <main>
          {heading ? (
            <VerifyClient userId={userId}>
              <div className={styles.who}>
                {heading.face && <Face seed={heading.face.seed} src={heading.face.src} size={64} />}
                <div className={styles.whoText}>
                  <h1 className={styles.name}>{heading.name}</h1>
                  <p className={styles.purpose}>
                    {CHAIN_UI
                      ? "Check this agent's vault, owner, receipts and signed card yourself. No account needed."
                      : "Check this agent's vault and signed card yourself. No account needed."}
                  </p>
                </div>
              </div>
            </VerifyClient>
          ) : (
            <section className={styles.lost}>
              <h1 className={styles.name}>No agent here.</h1>
              <p className={styles.purpose}>The link may be old, or this agent was retired.</p>
              <Link className={`${styles.run} ${styles.lostAction}`} href="/">
                Get an agent of your own
              </Link>
            </section>
          )}
        </main>
      </div>
    </div>
  );
}
