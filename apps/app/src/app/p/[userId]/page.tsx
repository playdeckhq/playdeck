import Link from "next/link";
import { Monogram } from "@/components/ui";
import { PersonaCardClient } from "./PersonaCardClient";
import type { AskState, PublicPersona } from "./utils";
import styles from "./card.module.css";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

interface PageProps {
  params: Promise<{ userId: string }>;
}

async function fetchPersona(userId: string): Promise<PublicPersona | null> {
  try {
    const res = await fetch(`${API}/api/persona/${userId}/public`, {
      next: { revalidate: 60 },
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(await res.text());
    return (await res.json()) as PublicPersona;
  } catch {
    return null;
  }
}

/**
 * Whether the owner lets anyone ask their persona: the API answers 404 when they do not. Any other failure is
 * "unknown", so a reading that failed is never shown as the owner's no.
 */
async function fetchAskState(userId: string): Promise<AskState> {
  try {
    const res = await fetch(`${API}/api/public/persona/${encodeURIComponent(userId)}/ask`, {
      next: { revalidate: 60 },
    });
    if (res.ok) return "open";
    if (res.status === 404) return "closed";
    console.error(`reading whether persona ${userId} takes questions failed: the API answered ${res.status}`);
    return "unknown";
  } catch (error) {
    console.error(`reading whether persona ${userId} takes questions failed`, error);
    return "unknown";
  }
}

export default async function PublicPersonaPage({ params }: PageProps) {
  const { userId } = await params;
  const [persona, askState] = await Promise.all([fetchPersona(userId), fetchAskState(userId)]);

  if (!persona) {
    return (
      <PublicShell>
        <main className={styles.main}>
          <header className={styles.top}>
            <span className="card-brand">
              <Monogram size="sm" />
              <span className="card-wordmark">
                play<b>deck</b>
              </span>
            </span>
          </header>
          <section className={styles.lost}>
            <h1 className={styles.lostTitle}>No card here</h1>
            <p className={styles.lostText}>The link may be old, or this replica was retired.</p>
            <Link className={styles.talk} href="/">
              Get a replica of your own
            </Link>
          </section>
        </main>
      </PublicShell>
    );
  }

  return (
    <PublicShell>
      <PersonaCardClient persona={persona} userId={userId} askState={askState} />
    </PublicShell>
  );
}

function PublicShell({ children }: { children: React.ReactNode }) {
  return <div className={`card-page ${styles.page}`}>{children}</div>;
}
