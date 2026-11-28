"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { Fingerprint, KeyRound, ShieldCheck } from "lucide-react";

import { Monogram } from "@/components/ui";
import { CHAIN_UI } from "@/lib/chainUi";
import { WalletRejected, messageOf } from "@/lib/concordium";
import { GOOGLE_CLIENT_ID, drawGoogleButton } from "@/lib/google-signin";
import { clientOrigin } from "@/lib/origin";
import { PasskeyClosed, enterWithPasskey, joinWithPasskey, passkeyOffered } from "@/lib/passkey-signin";
import { capturePlaydeckOAuthReq } from "@/lib/playdeck-oauth";
import { getSupabase } from "@/lib/supabase";
import {
  getWalletSignInConfig,
  signInWithTestKey,
  signInWithWallet,
  type SignInStage,
  type WalletSignInConfig,
} from "@/lib/wallet-signin";

import "./signin.css";

const SITE = "https://www.playdeck.co";

// Signing in with LinkedIn needs a LinkedIn app registered for this server, so it is offered only where the
// server's settings say there is one. A passkey and a wallet need no registration with anyone.
const LINKEDIN_SIGN_IN = process.env.NEXT_PUBLIC_FEATURE_LINKEDIN_SIGNIN === "true";

// After this long with no answer from the sign-in provider, the button says it is still working.
const SLOW_AFTER_MS = 3000;

type Way = "join" | "enter" | "wallet" | "test-key" | "linkedin" | "google";

/** Where signing in stands. "opening" is after the session exists and before the persona's page has loaded. */
type Stage = SignInStage | "passkey" | "google" | "opening";

/** What the person is told at each point: whose move it is, and where. */
const STAGE_LINE: Record<Stage, string> = {
  passkey: "Your device is asking for your face, fingerprint or PIN.",
  google: "Checking your Google sign-in…",
  finding: CHAIN_UI ? "Looking for the Concordium wallet in this browser…" : "Looking for your wallet in this browser…",
  connecting: "The wallet is asking to connect. Approve it there.",
  signing: CHAIN_UI
    ? "The wallet is showing a sign-in message. Sign it there. It sends no transaction and costs nothing."
    : "The wallet is showing a sign-in message. Sign it there. It costs nothing.",
  checking: CHAIN_UI ? "Checking the signature against your account on Concordium…" : "Checking the signature…",
  opening: "Signed in. Opening your replica…",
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

/** Whether a passkey can be used here, or that it is not known yet. */
type PasskeySays = "loading" | "offered" | "none";

/** The app's front door: set up a persona, or come back to one. */
export function SignIn() {
  const router = useRouter();
  const [server, setServer] = useState<ServerSays>("loading");
  const [passkey, setPasskey] = useState<PasskeySays>("loading");
  const [busyWith, setBusyWith] = useState<Way | null>(null);
  const [stage, setStage] = useState<Stage | null>(null);
  const [slow, setSlow] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [google, setGoogle] = useState<"off" | "loading" | "ready" | "failed">(GOOGLE_CLIENT_ID ? "loading" : "off");
  const googleSlot = useRef<HTMLDivElement>(null);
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

  // Which ways in this server and this browser can offer.
  useEffect(() => {
    let cancelled = false;
    getWalletSignInConfig()
      .then((config) => {
        if (!cancelled) setServer(config);
      })
      .catch(() => {
        if (!cancelled) setServer("unreachable");
      });
    passkeyOffered()
      .then((offered) => {
        if (!cancelled) setPasskey(offered ? "offered" : "none");
      })
      .catch(() => {
        if (!cancelled) setPasskey("none");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Google draws its own button into the slot; until it has, the slot keeps the button's height.
  useEffect(() => {
    const slot = googleSlot.current;
    if (!GOOGLE_CLIENT_ID || !slot) return;
    let cancelled = false;
    drawGoogleButton(slot, slot.clientWidth, {
      onStarted: () => {
        setBusyWith("google");
        setProblem(null);
        setNote(null);
        setStage("google");
      },
      onSignedIn: () => {
        setStage("opening");
        router.replace("/dashboard");
      },
      onFailed: (message) => {
        setBusyWith(null);
        setStage(null);
        setProblem(message);
      },
    })
      .then(() => {
        if (!cancelled) setGoogle("ready");
      })
      .catch((cause: unknown) => {
        console.warn("[sign-in] Google's button did not load", cause);
        if (!cancelled) setGoogle("failed");
      });
    return () => {
      cancelled = true;
    };
  }, [router]);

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
      // Closing the prompt is the person's choice. It gets a plain note, not an error.
      if (cause instanceof WalletRejected || cause instanceof PasskeyClosed) setNote(cause.message);
      else setProblem(messageOf(cause));
    }
  }

  /** There is a session now. The page stays busy until the persona's page has replaced it. */
  function openPersona() {
    setStage("opening");
    router.replace("/dashboard");
  }

  function withPasskey(way: "join" | "enter") {
    void run(way, async () => {
      setStage("passkey");
      await (way === "join" ? joinWithPasskey() : enterWithPasskey());
      openPersona();
    });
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
  else if (google === "failed") line = "Google sign-in did not load. Use a passkey, or reload the page to try again.";
  else if (server === "unreachable") line = "The server is not answering right now. Signing in works again when it does.";
  else if (passkey === "none" && walletOffered && CHAIN_UI) line = "This browser cannot use a passkey here. Use a wallet instead, or another device.";
  else if (passkey === "none") line = "This browser cannot use a passkey here. Try another browser or device.";

  return (
    <main className="si-page">
      <section className="si-card" aria-labelledby="si-title">
        <a className="si-brand" href={SITE} aria-label="Playdeck, the website">
          <Monogram size="sm" />
          <span className="si-wordmark">
            play<b>deck</b>
          </span>
        </a>

        <h1 id="si-title" className="si-title">
          {GOOGLE_CLIENT_ID ? "Welcome to Playdeck" : "Set up your Playdeck"}
        </h1>
        <p className="si-lede">
          {GOOGLE_CLIENT_ID
            ? "New here or coming back, it is the same button. No password to remember."
            : CHAIN_UI
            ? "Your face, fingerprint or device PIN is all it takes. No wallet, no email, no password."
            : "Your face, fingerprint or device PIN is all it takes. No email, no password."}
        </p>

        <div className="si-ways">
          {GOOGLE_CLIENT_ID && google !== "failed" && (
            <>
              <div ref={googleSlot} className="si-google" aria-busy={google === "loading"} />
              {passkey !== "none" && <p className="si-or">or</p>}
            </>
          )}
          {GOOGLE_CLIENT_ID && passkey !== "none" && (
            <>
              <button type="button" className="si-btn" disabled={busy || passkey === "loading"} onClick={() => withPasskey("join")}>
                <Fingerprint size={18} aria-hidden="true" />
                Create with a passkey
              </button>
              <p className="si-alt">
                Made one already?{" "}
                <button type="button" disabled={busy || passkey === "loading"} onClick={() => withPasskey("enter")}>
                  Sign in with your passkey
                </button>
              </p>
              <p className="si-hint">Passkeys work with Face ID, Touch ID, Windows Hello, Android phones and most password managers.</p>
            </>
          )}
          {!GOOGLE_CLIENT_ID && passkey !== "none" && (
            <>
              <button type="button" className="si-btn si-btn--main" disabled={busy || passkey === "loading"} onClick={() => withPasskey("join")}>
                <Fingerprint size={18} aria-hidden="true" />
                Create my Playdeck
              </button>
              <button type="button" className="si-btn" disabled={busy || passkey === "loading"} onClick={() => withPasskey("enter")}>
                I already have one
              </button>
            </>
          )}
          {LINKEDIN_SIGN_IN && (
            <button type="button" className="si-btn" disabled={busy} onClick={withLinkedIn}>
              <LinkedInLogo />
              {busyWith === "linkedin" && slow ? "Still going…" : "Continue with LinkedIn"}
            </button>
          )}
          {testAccount !== null && (
            <button type="button" className="si-btn" disabled={busy} onClick={() => withTestKey(testAccount)}>
              <KeyRound size={16} aria-hidden="true" />
              Sign in with this machine’s test key
            </button>
          )}
        </div>

        {line !== null && (
          <p className="si-status" aria-live="polite">
            {line}
          </p>
        )}
        {!busy && (problem !== null || returnedWithError) && (
          <p className="si-error" role="alert">
            {problem ?? "Sign-in did not go through. Try again."}
          </p>
        )}

        {/* A picture of what is being set up, not a control: nothing in it can be clicked. */}
        <div className="si-example" role="img" aria-label="An example Playdeck with 1 draft waiting for your yes. It asks before acting.">
          <img className="si-example-face" src="/people/clara.svg" alt="" width={44} height={44} />
          <div className="si-example-text">
            <span className="si-example-name">
              Your Playdeck<span className="si-example-tag">example</span>
            </span>
            <span className="si-example-line">1 draft waiting for your yes</span>
            <span className="si-example-pill">
              <ShieldCheck size={13} aria-hidden="true" />
              Asks before acting
            </span>
          </div>
        </div>

        {walletOffered && (
          <div className="si-help">
            <span>Signed up with a wallet?</span>
            <button type="button" disabled={busy} onClick={withWallet}>
              Use the wallet
            </button>
          </div>
        )}
      </section>

      <footer className="si-foot">
        {CHAIN_UI && <a href="/proof">See the proof</a>}
        <a href="/terms">Terms</a>
        <a href="/privacy">Privacy</a>
        <a href="/security">Security</a>
        <a href="/data-deletion">Delete your data</a>
        <a href="/contact">Contact</a>
      </footer>
    </main>
  );
}
