const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

/** What the API found when it last checked the sealed vault's proof. The route is public. */
export interface VaultStatus {
  /** This server has a vault to talk to. */
  configured: boolean;
  reachable: boolean;
  /** Running without confidential hardware, as on a developer's machine. Never trusted. */
  fake: boolean;
  app_id: string | null;
  /** The hash of the exact code the hardware measured. */
  compose_hash: string | null;
  /** The hardware's signed statement checked out with the verifier. */
  quote_verified: boolean | null;
  /** That statement was made for this vault's key and the fresh number the API sent. */
  bound_to_key: boolean | null;
  /** The measured code is the one this server expects. */
  code_matches: boolean | null;
  /** When the check ran, as an ISO time in UTC. */
  checked_at: string | null;
  problem: string | null;
  /** All of the above hold. */
  trusted: boolean;
}

/** The vault's state as the API last checked it, or null when the API did not answer. */
export async function getVaultStatus(): Promise<VaultStatus | null> {
  try {
    const response = await fetch(`${API}/api/vault/status`);
    if (!response.ok) return null;
    return (await response.json()) as VaultStatus;
  } catch {
    return null;
  }
}
