/**
 * Facts an owner proves about themselves, for their persona to carry (services/api/api/owner_proofs.py).
 *
 * The proof is made in the owner's own Concordium wallet with zero knowledge: it shows that a fact holds, never the
 * value behind it. Playdeck's gate checks the wallet's answer against Concordium and anchors it; this file asks the
 * API to start and finish that round and asks the wallet in between. No birth date, country or name passes through.
 */
import type { VerificationRequestV1 } from "@concordium/web-sdk";

import { apiGet, apiPost } from "./api";
import { isRejection, openWallet, WalletError, WalletRejected, type BuiltCall } from "./concordium";

/** The fact names shared with other teams' agents (x402 issue 4182), so their gates read ours. */
export type OwnerFact = "adult" | "eu-residence" | "eu-nationality";

export const OWNER_FACT_TEXT: Record<OwnerFact, { choice: string; proved: string }> = {
  adult: { choice: "I am 18 or older", proved: "18 or older" },
  "eu-residence": { choice: "I live in the EU", proved: "lives in the EU" },
  "eu-nationality": { choice: "I am a national of an EU country", proved: "national of an EU country" },
};

export interface OwnerProof {
  id: string;
  badge: string;
  owner_account: string;
  facts: OwnerFact[];
  proves: OwnerFact[];
  status: "pending" | "proved" | "withdrawn";
  request_transaction: string;
  record_transaction: string | null;
  pin_transaction: string | null;
  proved_at: string | null;
  created_at: string | null;
}

interface StartedProof {
  id: string;
  badge: string;
  facts: OwnerFact[];
  /** What the wallet is asked, already anchored on Concordium. Passed to the wallet unchanged. */
  request: VerificationRequestV1.JSON;
}

export const listOwnerProofs = (userId: string) =>
  apiGet<{ proofs: OwnerProof[] }>(`/api/concordium/${userId}/owner-proofs`).then((answer) => answer.proofs);

export const startOwnerProof = (userId: string, account: string, facts: OwnerFact[]) =>
  apiPost<StartedProof>(`/api/concordium/${userId}/owner-proofs`, { owner_account: account, facts });

export const finishOwnerProof = (userId: string, proofId: string, account: string, presentation: unknown) =>
  apiPost<OwnerProof>(`/api/concordium/${userId}/owner-proofs/${proofId}/finish`, { owner_account: account, presentation });

export const buildOwnerProofPin = (userId: string, proofId: string, account: string) =>
  apiPost<{ transaction: BuiltCall }>(`/api/concordium/${userId}/owner-proofs/${proofId}/pin`, { owner_account: account });

export const recordOwnerProofPin = (userId: string, proofId: string, account: string, hash: string, sponsor: string | null) =>
  apiPost<OwnerProof>(`/api/concordium/${userId}/owner-proofs/${proofId}/pinned`, { owner_account: account, transaction_hash: hash, sponsor });

/** Where anyone can fetch the newest proof and check it against a Concordium node. */
export const ownerProofAddress = (userId: string) =>
  `${process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000"}/api/concordium/${userId}/.well-known/concordium-proof.json`;

/** The wallet on testnet and its active account, before anything is asked of it. */
export const openProofWallet = openWallet;

/**
 * Ask the wallet for the proof. The wallet shows the owner each statement and makes the proof from the identity
 * behind the account; it answers with statements and proofs only. Resolves with the answer as plain JSON.
 */
export async function proveInWallet(provider: Awaited<ReturnType<typeof openWallet>>["provider"], request: VerificationRequestV1.JSON): Promise<unknown> {
  // Wallets from before version 2.9 know the older kind of proof only. That kind cannot be anchored and checked by
  // a stranger the same way, so it is not used in its place: the owner is told to update.
  if (typeof provider.requestVerifiablePresentationV1 !== "function") {
    throw new WalletError("This version of the Concordium wallet cannot make this proof. Update the wallet extension, then try again.");
  }
  const sdk = await import("@concordium/web-sdk");
  try {
    const presentation = await provider.requestVerifiablePresentationV1(sdk.VerificationRequestV1.fromJSON(request));
    return JSON.parse(JSON.stringify(presentation)) as unknown;
  } catch (cause) {
    if (isRejection(cause)) throw new WalletRejected("You did not approve the proof, so nothing was proved.", { cause });
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new WalletError(`The wallet could not make the proof. It said: ${detail}`, { cause });
  }
}
