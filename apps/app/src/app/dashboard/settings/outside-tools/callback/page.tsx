"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import { useDashboard } from "@/contexts/DashboardContext";
import { messageOf } from "@/lib/concordium";
import { finishSignIn, signInReturnPath, takeSignInAnswer, type SignInAnswer } from "@/lib/outsideTools";

/**
 * /dashboard/settings/outside-tools/callback: where a sign-in server sends the owner back. The answer goes to
 * Playdeck's server in the session signed in here, which finishes the sign-in only for the account that started it,
 * and the owner is taken on to the outside-tools page.
 */
export default function OutsideSignInCallbackPage() {
  const { user } = useDashboard();
  const userId = user?.id;
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  // Read once: strict mode runs effects twice, and the first run takes the answer off the address.
  const answer = useRef<SignInAnswer | null>(null);
  // Sent once: its state works once, so a second send could only be refused.
  const isSent = useRef(false);

  useEffect(() => {
    if (answer.current === null) answer.current = takeSignInAnswer();
  }, []);

  useEffect(() => {
    if (!userId || isSent.current || answer.current === null) return;
    isSent.current = true;
    // Reached with nothing to hand over, as from the history: there is no sign-in to finish.
    if (!answer.current.state && !answer.current.error) {
      router.replace("/dashboard/settings/outside-tools");
      return;
    }
    finishSignIn(answer.current)
      .then((finished) => router.replace(signInReturnPath(finished)))
      .catch((cause: unknown) => {
        console.error("Finishing a sign-in failed", cause);
        setError(messageOf(cause));
      });
  }, [userId, router]);

  return (
    <div className="settings-main sm-page agt-page">
      <div className="settings-header">
        <h1 className="display-s">Outside tools</h1>
      </div>
      <div className="agt-body">
        <section className="you-sec">
          {error ? (
            <div className="sm-error" role="alert">
              <span>The sign-in did not finish. {error}</span>
              <Link className="pd-btn" href="/dashboard/settings/outside-tools">
                Back to outside tools
              </Link>
            </div>
          ) : (
            <p className="agt-quiet" aria-busy="true">
              Finishing your sign-in…
            </p>
          )}
        </section>
      </div>
    </div>
  );
}
