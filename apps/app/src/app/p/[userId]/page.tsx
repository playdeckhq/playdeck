import Link from "next/link";
import { Monogram } from "@/components/ui";
import { PersonaCardClient } from "./PersonaCardClient";
import type { PublicPersona } from "./utils";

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

export default async function PublicPersonaPage({ params }: PageProps) {
  const { userId } = await params;
  const persona = await fetchPersona(userId);

  if (!persona) {
    return (
      <PublicShell>
        <main className="card-col">
          <header className="card-top">
            <span className="card-brand">
              <Monogram size="sm" />
              <span className="card-wordmark">
                play<b>deck</b>
              </span>
            </span>
          </header>
          <section className="card-lost">
            <h1 className="card-name">No card here.</h1>
            <p className="card-lede">The link may be old, or this persona was retired.</p>
            <Link className="card-btn card-btn--main" href="/">
              Get a persona of your own
            </Link>
          </section>
        </main>
      </PublicShell>
    );
  }

  return (
    <PublicShell>
      <PersonaCardClient persona={persona} userId={userId} />
    </PublicShell>
  );
}

function PublicShell({ children }: { children: React.ReactNode }) {
  return <div className="card-page">{children}</div>;
}
