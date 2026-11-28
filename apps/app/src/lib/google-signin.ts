/**
 * Signing in with Google, through Google's own button (Google Identity Services).
 *
 * Google hands the page an ID token, and Supabase checks it and makes the session (signInWithIdToken). A redirect
 * sign-in would work too, but Google's screen would then name the database's address instead of this site.
 * The token asks for nothing beyond name, email address and picture.
 */
import { getSupabase } from "./supabase";

/** The Google client this site is registered as. Empty until one is set up, and then Google is not offered. */
export const GOOGLE_CLIENT_ID = (process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID ?? "").trim();

const SCRIPT_SRC = "https://accounts.google.com/gsi/client";

interface CredentialResponse {
  credential: string;
}

interface ButtonOptions {
  type: "standard";
  theme: "outline";
  size: "large";
  text: "continue_with";
  shape: "rectangular";
  logo_alignment: "center";
  width: number;
}

interface GoogleIdentity {
  initialize(options: {
    client_id: string;
    callback: (response: CredentialResponse) => void;
    nonce: string;
    ux_mode: "popup";
    use_fedcm_for_button: boolean;
    itp_support: boolean;
  }): void;
  renderButton(parent: HTMLElement, options: ButtonOptions): void;
}

declare global {
  interface Window {
    google?: { accounts: { id: GoogleIdentity } };
  }
}

let loading: Promise<GoogleIdentity> | null = null;

/** Google's script, loaded once per page. A failed load can be tried again by calling this again. */
function loadGoogle(): Promise<GoogleIdentity> {
  if (window.google?.accounts?.id) return Promise.resolve(window.google.accounts.id);
  if (loading) return loading;
  loading = new Promise<GoogleIdentity>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SCRIPT_SRC;
    script.async = true;
    script.onload = () => {
      if (window.google?.accounts?.id) resolve(window.google.accounts.id);
      else reject(new Error("Google's sign-in script loaded without its sign-in part."));
    };
    script.onerror = () => reject(new Error("Google's sign-in script did not load."));
    document.head.appendChild(script);
  }).catch((cause: unknown) => {
    loading = null;
    throw cause;
  });
  return loading;
}

function randomNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Draws Google's button into `parent`. When the person finishes on Google's side, the session is made and
 * `onSignedIn` runs; a failure goes to `onFailed` with words for the person.
 *
 * Google gets the SHA-256 of a fresh nonce and Supabase the nonce itself, so a token taken from another sign-in
 * cannot be replayed here (Supabase's documented pairing for signInWithIdToken).
 */
export async function drawGoogleButton(
  parent: HTMLElement,
  width: number,
  hooks: { onStarted: () => void; onSignedIn: () => void; onFailed: (message: string) => void },
): Promise<void> {
  const google = await loadGoogle();
  const nonce = randomNonce();
  google.initialize({
    client_id: GOOGLE_CLIENT_ID,
    nonce: await sha256Hex(nonce),
    ux_mode: "popup",
    use_fedcm_for_button: true,
    itp_support: true,
    callback: ({ credential }) => {
      hooks.onStarted();
      getSupabase()
        .auth.signInWithIdToken({ provider: "google", token: credential, nonce })
        .then(({ error }) => {
          if (error) {
            console.warn("[sign-in] Google token refused", error.message);
            hooks.onFailed("Google sign-in did not go through. Try again.");
            return;
          }
          hooks.onSignedIn();
        })
        .catch((cause: unknown) => {
          console.warn("[sign-in] Google sign-in failed", cause);
          hooks.onFailed("The server could not be reached. Check your connection, then try again.");
        });
    },
  });
  google.renderButton(parent, {
    type: "standard",
    theme: "outline",
    size: "large",
    text: "continue_with",
    shape: "rectangular",
    logo_alignment: "center",
    // Google draws its button between 200 and 400 pixels wide.
    width: Math.max(200, Math.min(400, Math.floor(width))),
  });
}
