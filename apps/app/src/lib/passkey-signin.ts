/**
 * Signing in with a passkey, and setting up a new Playdeck with one.
 *
 * The API asks a question, the device's passkey answers it, and the API checks the answer against the passkey's own
 * key (services/api/api/passkey_auth.py). What comes back is a token that works once, which Supabase exchanges for a
 * session. No wallet, no address and no password is involved.
 */
import { apiFailure } from "./api";
import { getSupabase } from "./supabase";
import { assertionJSON, attestationJSON, creationOptions, passkeysSupported, requestOptions, type CreationOptionsJSON, type RequestOptionsJSON } from "./webauthn";

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

interface PasskeyConfig {
  available: boolean;
  /** The site passkeys are bound to. On any other address of the app they cannot be used. */
  rp_id: string;
}

/** The person closed the device's prompt, which is their choice and not a failure. */
export class PasskeyClosed extends Error {}

async function ask<T>(path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(
      `${API_BASE}/api/auth/passkey${path}`,
      body === undefined
        ? undefined
        : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
    );
  } catch (cause) {
    throw new Error("The server could not be reached. Check your connection, then try again.", { cause });
  }
  if (!response.ok) throw await apiFailure(response, { signingIn: true });
  return response.json() as Promise<T>;
}

/** Whether a passkey can be used here: the browser can, the server can, and this is the site they are bound to. */
export async function passkeyOffered(): Promise<boolean> {
  if (!passkeysSupported()) return false;
  const config = await ask<PasskeyConfig>("/config");
  return config.available && config.rp_id === window.location.hostname;
}

async function prompt(open: () => Promise<Credential | null>): Promise<Credential | null> {
  try {
    return await open();
  } catch (cause) {
    // WebAuthn gives one name to closing the prompt, letting it run out and having no passkey, on purpose: a site may
    // not learn which. So the words cover all three.
    if (cause instanceof DOMException && cause.name === "NotAllowedError") {
      throw new PasskeyClosed("No passkey was used. Try again when you are ready.", { cause });
    }
    throw new Error("This device could not use a passkey. Try another browser or device.", { cause });
  }
}

async function finish(credential: unknown): Promise<void> {
  const { token_hash } = await ask<{ token_hash: string }>("/finish", { credential });
  // The token is the kind Supabase puts in a sign-in link. No mail is involved: the API had it made.
  const { error } = await getSupabase().auth.verifyOtp({ token_hash, type: "magiclink" });
  if (error) throw new Error("Your passkey was checked, but the session did not start. Try again.", { cause: error });
}

/** Makes a passkey on this device and a Playdeck with it. Resolves once there is a session. */
export async function joinWithPasskey(): Promise<void> {
  const options = await ask<CreationOptionsJSON>("/start", { purpose: "new" });
  await finish(attestationJSON(await prompt(() => navigator.credentials.create({ publicKey: creationOptions(options) }))));
}

/** Signs in with a passkey made before. The device offers the ones it has. Resolves once there is a session. */
export async function enterWithPasskey(): Promise<void> {
  const options = await ask<RequestOptionsJSON>("/start", { purpose: "enter" });
  await finish(assertionJSON(await prompt(() => navigator.credentials.get({ publicKey: requestOptions(options) }))));
}
