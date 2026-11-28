/**
 * Gate URLs: the Playdeck door in front of any agent (services/api/api/gates.py). The gateway checks each caller
 * against Concordium and sends what it lets through on to the owner's address with a secret header.
 */
import { apiDelete, apiGet, apiPatch, apiPost, invalidate } from "./api";

export type GateKind = "a2a" | "mcp" | "web";
export type GateAccess = "verified" | "public";

export const GATE_KINDS: GateKind[] = ["a2a", "mcp", "web"];

export const KIND_WORDS: Record<GateKind, string> = {
  a2a: "A2A agent",
  mcp: "Tool server (MCP)",
  web: "Web or JSON address",
};

export const ACCESS_WORDS: Record<GateAccess, string> = {
  verified: "Agents with a verified owner",
  public: "Anyone, with a limit per caller",
};

export const MAX_GATE_NAME = 80;
export const MAX_PER_MINUTE = 600;
export const DEFAULT_PER_MINUTE = 10;
/** The header the agent behind the gate checks for the secret. */
export const SECRET_HEADER = "Playdeck-Gate-Secret";

export interface Gate {
  id: string;
  slug: string;
  url: string;
  name: string;
  kind: GateKind;
  target_url: string;
  /** The gated agent card, for an A2A agent. */
  card_url: string | null;
  access: GateAccess;
  public_per_minute: number;
  /** Stored and shown. Charging for a gate is still being built, so `charged` is false. */
  price: { micro_ccd: string; charged: boolean } | null;
  secret_hint: string;
  enabled: boolean;
  created_at: string | null;
}

export interface NewGate {
  name: string;
  kind: GateKind;
  target_url: string;
  access: GateAccess;
  public_per_minute?: number;
  /** Millionths of a CCD as a whole-number string: an amount never passes through a JS number. */
  price_micro_ccd?: string;
}

export interface MadeGate {
  gate: Gate;
  /** Shown once. */
  secret: string;
  secret_header: string;
}

export interface GateDecision {
  at: string;
  method: string;
  path: string;
  allowed: boolean;
  error: string | null;
  level: "verified" | "public" | null;
  badge: string | null;
  ownerAccount: string | null;
  hash: string;
}

const GATES = "/api/gates/";

export function getGates(): Promise<{ gates: Gate[] }> {
  return apiGet<{ gates: Gate[] }>(GATES, { noCache: true });
}

export async function makeGate(gate: NewGate): Promise<MadeGate> {
  const made = await apiPost<MadeGate>(GATES, gate);
  invalidate(GATES);
  return made;
}

export async function switchGate(id: string, enabled: boolean): Promise<Gate> {
  const { gate } = await apiPatch<{ gate: Gate }>(`${GATES}${id}`, { enabled });
  invalidate(GATES);
  return gate;
}

export async function deleteGate(id: string): Promise<Gate> {
  const { gate } = await apiDelete<{ gate: Gate }>(`${GATES}${id}`);
  invalidate(GATES);
  return gate;
}

export function getGateDecisions(id: string): Promise<{ decisions: GateDecision[]; available: boolean }> {
  return apiGet<{ decisions: GateDecision[]; available: boolean }>(`${GATES}${id}/decisions`, { noCache: true });
}

// The app targets ES2017, which has no bigint literals; BigInt() gives the same values.
const MICRO_PER_CCD = BigInt(1_000_000);

// Whole CCD and up to six decimals: the price an owner types, before it is turned into millionths.
const CCD_AMOUNT = /^(\d{1,4})(?:\.(\d{1,6}))?$/;

/** Millionths of a CCD from what the owner typed, as a bigint, or null when it is not an amount. */
export const NO_MICRO = BigInt(0);

export function microCcdOf(text: string): bigint | null {
  const match = CCD_AMOUNT.exec(text.trim());
  if (!match) return null;
  const whole = BigInt(match[1] ?? "0");
  const fraction = BigInt((match[2] ?? "").padEnd(6, "0"));
  return whole * MICRO_PER_CCD + fraction;
}

/** A price in millionths of a CCD, written as CCD. */
export function ccdOf(micro: string): string {
  const value = BigInt(micro);
  const whole = value / MICRO_PER_CCD;
  const fraction = (value % MICRO_PER_CCD).toString().padStart(6, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction} CCD` : `${whole} CCD`;
}

/** Why a caller was turned away, in a few words for the owner. */
export const REFUSAL_WORDS: Record<string, string> = {
  agent_proof_required: "No badge",
  badge_header_missing: "No badge",
  badge_header_invalid: "Not a badge",
  unknown_badge: "Unknown badge",
  untrusted_registry: "Untrusted registry",
  bad_signature: "Signature did not hold",
  expired: "Signature too old",
  replay: "Sent twice",
  key_mismatch: "Wrong key for its badge",
  revoked: "Agent switched off",
  owner_denied: "Owner turned away",
  rate_limited: "Over the limit",
  registry_unavailable: "Registry unreachable",
  verification_unavailable: "Could not check",
};
