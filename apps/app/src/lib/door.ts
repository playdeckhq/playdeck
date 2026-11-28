/**
 * The owner's door: who may ask their persona for what (services/api/api/door.py).
 *
 * For talking to the persona, and for each thing an outside agent may ask it to do, the owner picks who may ask.
 * The gate checks callers against Concordium; this file only reads and changes the owner's choice.
 */
import { apiGet, apiPut } from "./api";
import type { OwnerFact } from "./owner-proof";

export type DoorLevel = "anyone" | "verified" | "facts" | "named";

export interface DoorRule {
  level: DoorLevel;
  facts: OwnerFact[];
}

export interface Door {
  /** One entry per kind of request. Null: the owner set no rule for it. */
  kinds: Record<string, DoorRule | null>;
  /** Badges and Concordium accounts of the agents the owner named. */
  named: string[];
  max_proof_age_days: number;
  /**
   * Also take agents an Agent ID holder stands behind, where a rule asks for a verified owner or a proved fact.
   * The gate reads Agent ID from BNB Chain. Such an agent has no verified owner on Concordium.
   */
  agent_id: boolean;
  kind_words: Record<string, string>;
  levels: DoorLevel[];
  facts: Record<OwnerFact, string>;
  /** The kinds the gate decides before a call reaches the persona. */
  enforced_at_gate: string[];
}

export interface DoorChange {
  kinds?: Record<string, DoorRule | null>;
  named?: string[];
  max_proof_age_days?: number;
  agent_id?: boolean;
}

export const getDoor = (userId: string) => apiGet<Door>(`/api/concordium/${userId}/door`);

export const changeDoor = (userId: string, change: DoorChange) => apiPut<Door>(`/api/concordium/${userId}/door`, change);
