/**
 * Signing in with a Concordium wallet.
 *
 * The API writes a message, the wallet signs it, and the API checks the signature against the account's keys on
 * Concordium (services/api/api/wallet_auth.py). What comes back is a token that works once, which Supabase
 * exchanges for a session. Nothing is sent to the chain and nothing is paid.
 */
import type { AccountTransactionSignature } from "@concordium/web-sdk";

import { apiFailure } from "./api";
import { WalletError, WalletRejected, isRejection, openWallet } from "./concordium";
import { getSupabase } from "./supabase";

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

export interface WalletSignInConfig {
  /** False when this server has nothing to check a wallet's signature with, so the wallet is not offered. */
  available: boolean;
  network: string;
  /** Set only on a developer's own machine that has a test key: the account that key signs in as. */
  dev_account: string | null;
}

/** Where a sign-in stands, so the page can say whose move it is. */
export type SignInStage = "finding" | "connecting" | "signing" | "checking";

interface Challenge {
  nonce: string;
  message: string;
}

/**
 * One call to the sign-in routes. They take no session, because whoever calls them is not signed in yet.
 * A refusal is thrown with the response body as its message, the way the API helper does it, so `messageOf`
 * shows the API's own words.
 */
async function ask<T>(path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(
      `${API_BASE}/api/auth/wallet${path}`,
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

export const getWalletSignInConfig = () => ask<WalletSignInConfig>("/config");

/** Hands the signed message back. When the API bears the signature out, the browser gets a session. */
async function finish(nonce: string, signature: unknown): Promise<void> {
  const { token_hash } = await ask<{ token_hash: string }>("/verify", { nonce, signature });
  // The token is the kind Supabase puts in a sign-in link. No mail is involved: the API had it made.
  const { error } = await getSupabase().auth.verifyOtp({ token_hash, type: "magiclink" });
  if (error) {
    throw new Error("Your account was checked, but the session did not start. Try again.", { cause: error });
  }
}

/**
 * Sign in with the Concordium wallet in this browser. Resolves once there is a session.
 * Throws WalletRejected when the person closes the wallet's request, which is their choice and not a failure.
 */
export async function signInWithWallet(onStage: (stage: SignInStage) => void): Promise<void> {
  onStage("finding");
  const { provider, account } = await openWallet(() => onStage("connecting"));
  const challenge = await ask<Challenge>("/challenge", { account });

  onStage("signing");
  let signature: AccountTransactionSignature;
  try {
    signature = await provider.signMessage(account, challenge.message);
  } catch (cause) {
    if (isRejection(cause)) throw new WalletRejected("You did not sign, so nobody was signed in.", { cause });
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new WalletError(`The wallet could not sign the message. It said: ${detail}`, { cause });
  }

  onStage("checking");
  await finish(challenge.nonce, signature);
}

/**
 * Local development only: sign in as the server's test account, with the server's test key signing in place of
 * a wallet. Everything after the signature is the same as for a wallet.
 */
export async function signInWithTestKey(account: string): Promise<void> {
  const challenge = await ask<Challenge>("/challenge", { account });
  const { signature } = await ask<{ signature: unknown }>("/dev-sign", { nonce: challenge.nonce });
  await finish(challenge.nonce, signature);
}
