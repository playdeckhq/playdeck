"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { KeyRound, Wallet } from "lucide-react";

import { Monogram } from "@/components/ui";
import { WalletRejected, messageOf } from "@/lib/concordium";
import { clientOrigin } from "@/lib/origin";
import { capturePlaydeckOAuthReq } from "@/lib/playdeck-oauth";
import { getSupabase } from "@/lib/supabase";
import {
  getWalletSignInConfig,
  signInWithTestKey,
  signInWithWallet,
  type SignInStage,
  type WalletSignInConfig,
} from "@/lib/wallet-signin";

const SITE = "https://www.playdeck.co";

// Concordium's own page on installing the wallet extension and making an account in it.
const GET_WALLET = "https://docs.concordium.com/en/mainnet/docs/browser-wallet/setup-browser-wallet.html";

// Signing in with LinkedIn needs a LinkedIn app registered for this server, so it is offered only where the
// server's settings say there is one. The wallet needs no registration with anyone.
const LINKEDIN_SIGN_IN = process.env.NEXT_PUBLIC_FEATURE_LINKEDIN_SIGNIN === "true";

// After this long with no answer from the sign-in provider, the button says it is still working.
const SLOW_AFTER_MS = 3000;


type Way = "wallet" | "test-key" | "linkedin";

/** Where signing in stands. "opening" is after the session exists and before the persona's page has loaded. */
type Stage = SignInStage | "opening";

/** What the person is told at each point: whose move it is, and where. */
const STAGE_LINE: Record<Stage, string> = {
  finding: "Looking for the Concordium wallet in this browser…",
  connecting: "The wallet is asking to connect. Approve it there.",
  signing: "The wallet is showing a sign-in message. Sign it there. It sends no transaction and costs nothing.",
  checking: "Checking the signature against your account on Concordium…",
  opening: "Signed in. Opening your persona…",
};

/** What the API said about signing in with a wallet, or that it has not answered. */
type ServerSays = WalletSignInConfig | "loading" | "unreachable";

function LinkedInLogo() {
  return (
    <svg aria-hidden="true" width={18} height={18} viewBox="0 0 24 24">
      <path fill="#0A66C2" d="M20.45 20.45h-3.55v-5.57c0-1.33-.02-3.04-1.85-3.04-1.85 0-2.13 1.45-2.13 2.94v5.67H9.36V9h3.41v1.56h.05c.48-.91 1.65-1.85 3.4-1.85 3.64 0 4.31 2.4 4.31 5.51v6.23zM5.34 7.43a2.06 2.06 0 11.01-4.13 2.06 2.06 0 010 4.13zM7.12 20.45H3.56V9h3.56v11.45zM22.22 0H1.77C.79 0 0 .77 0 1.72v20.56C0 23.23.79 24 1.77 24h20.45c.98 0 1.78-.77 1.78-1.72V1.72C24 .77 23.2 0 22.22 0z" />
    </svg>
  );
}

const neverChanges = () => () => {};

/** True when the sign-in provider sent the person back here with an error in the address. */
function cameBackWithError(): boolean {
  return new URLSearchParams(window.location.search).has("error") || window.location.hash.includes("error=");
}

/** The app's front door: sign in, or make a persona with the same button. */
export function SignIn() {
  const router = useRouter();
  const [server, setServer] = useState<ServerSays>("loading");
  const [busyWith, setBusyWith] = useState<Way | null>(null);
  const [stage, setStage] = useState<Stage | null>(null);
  const [slow, setSlow] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // Read from the address, which the server cannot see: false there, the real answer in the browser.
  const returnedWithError = useSyncExternalStore(neverChanges, cameBackWithError, () => false);

  useEffect(() => {
    capturePlaydeckOAuthReq();
  }, []);

  // Someone already signed in goes straight to their persona, and so does someone who just came back signed in.
  useEffect(() => {
    const supabase = getSupabase();
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (!session) return;
      if (event !== "SIGNED_IN" && event !== "TOKEN_REFRESHED" && event !== "INITIAL_SESSION") return;
      // The provider returns the session in the address. It is not left there.
      if (window.location.hash) window.history.replaceState(null, "", window.location.pathname);
      router.replace("/dashboard");
    });
    // Older versions of the client do not announce a session that was already there, so it is also asked for.
    void supabase.auth.getSession().then(({ data: { session } }) => {
      if (session) router.replace("/dashboard");
    });
    return () => subscription.unsubscribe();
  }, [router]);

  // Whether this server can check a wallet's signature, and whether it has a test key to offer.
  useEffect(() => {
    let cancelled = false;
    getWalletSignInConfig()
      .then((config) => {
        if (!cancelled) setServer(config);
      })
      .catch(() => {
        if (!cancelled) setServer("unreachable");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (busyWith !== "linkedin") return;
    const timer = setTimeout(() => setSlow(true), SLOW_AFTER_MS);
    return () => clearTimeout(timer);
  }, [busyWith]);

  /** Runs one way of signing in with the page marked busy, and shows its failure instead of throwing. */
  async function run(way: Way, action: () => Promise<void>) {
    setBusyWith(way);
    setProblem(null);
    setNote(null);
    try {
      await action();
    } catch (cause) {
      setBusyWith(null);
      setStage(null);
      setSlow(false);
      // Closing the wallet's request is the person's choice. It gets a plain note, not an error.
      if (cause instanceof WalletRejected) setNote(cause.message);
      else setProblem(messageOf(cause));
    }
  }

  /** There is a session now. The page stays busy until the persona's page has replaced it. */
  function openPersona() {
    setStage("opening");
    router.replace("/dashboard");
  }

  function withWallet() {
    void run("wallet", async () => {
      await signInWithWallet(setStage);
      openPersona();
    });
  }

  function withTestKey(account: string) {
    void run("test-key", async () => {
      setStage("checking");
      await signInWithTestKey(account);
      openPersona();
    });
  }

  function withLinkedIn() {
    void run("linkedin", async () => {
      const { error } = await getSupabase().auth.signInWithOAuth({
        provider: "linkedin_oidc",
        options: { redirectTo: clientOrigin() },
      });
      // With no error the browser is already on its way to the provider, and this page is left as it is.
      if (error) throw new Error("Sign-in did not go through. Try again.", { cause: error });
    });
  }

  const busy = busyWith !== null;
  const walletOffered = server === "loading" || server === "unreachable" || server.available;
  const testAccount = typeof server === "object" ? server.dev_account : null;

  let line: string | null = null;
  if (stage !== null) line = STAGE_LINE[stage];
  else if (note !== null) line = note;
  else if (server === "unreachable") line = "The server is not answering right now. Signing in works again when it does.";
  else if (!walletOffered) line = "Signing in with a Concordium wallet is not set up on this server yet.";

  return (
    <main className="door">
      <section className="door-card" aria-labelledby="door-title">
        <a className="door-brand" href={SITE} aria-label="Playdeck, the website">
          <Monogram size="sm" />
          <span className="door-wordmark">
            play<b>deck</b>
          </span>
        </a>

        <h1 id="door-title">Sign in to Playdeck</h1>
        <p className="door-lede">New here? Signing in the first time sets up your assistant.</p>

        <div className="door-ways">
          {walletOffered && (
            <button type="button" className="door-btn door-btn--main" disabled={busy} onClick={withWallet}>
              <Wallet size={18} aria-hidden="true" />
              Continue with Concordium wallet
            </button>
          )}
          {LINKEDIN_SIGN_IN && (
            <button type="button" className="door-btn" disabled={busy} onClick={withLinkedIn}>
              <LinkedInLogo />
              {busyWith === "linkedin" && slow ? "Still going…" : "Continue with LinkedIn"}
            </button>
          )}
          {testAccount !== null && (
            <button type="button" className="door-btn" disabled={busy} onClick={() => withTestKey(testAccount)}>
              <KeyRound size={16} aria-hidden="true" />
              Sign in with this machine’s test key
            </button>
          )}
        </div>

        {line !== null && (
          <p className="door-status" aria-live="polite">
            {line}
          </p>
        )}
        {!busy && (problem !== null || returnedWithError) && (
          <p className="door-error" role="alert">
            {problem ?? "Sign-in did not go through. Try again."}
          </p>
        )}

        <p className="door-note">No password and nothing to pay. Signing in sends no transaction.</p>

        <div className="door-help">
          <span>No wallet yet?</span>
          <a href={GET_WALLET} target="_blank" rel="noreferrer">
            Get the Concordium Wallet
          </a>
        </div>
      </section>

      <footer className="door-foot">
        <a href="/terms">Terms</a>
        <a href="/privacy">Privacy</a>
        <a href="/security">Security</a>
        <a href="/data-deletion">Delete your data</a>
        <a href="/contact">Contact</a>
      </footer>
    </main>
  );
}
