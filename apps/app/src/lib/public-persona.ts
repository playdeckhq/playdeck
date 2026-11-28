/**
 * Ask my persona: the owner's choice of what anyone may ask about (services/api/api/public_persona.py), and the
 * public question box on the card.
 */
import { apiFailure, apiGet, apiPut, invalidate, reach } from "./api";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

export type CardField = "name" | "headline" | "bio";

export const CARD_FIELDS: readonly CardField[] = ["name", "headline", "bio"];

/** The API refuses longer notes and more facts; the settings page stops at the same bounds. */
export const MAX_NOTE = 1000;
export const MAX_SHARED_FACTS = 50;
export const MAX_QUESTION = 500;

export interface SharingChoice {
  enabled: boolean;
  fields: CardField[];
  fact_ids: string[];
  note: string;
}

export interface Sharing extends SharingChoice {
  user_id: string;
  /** The card's own words for each field, as a stranger would be told them. */
  card: Record<CardField, string>;
}

export interface AnswerSource {
  kind: "profile" | "memory" | "note";
  label: string;
}

export interface PublicAnswer {
  answer: string;
  sources: AnswerSource[];
  verified_owner: boolean;
}

const SHARING_PATH = "/api/sharing/";

export function getSharing(): Promise<Sharing> {
  return apiGet<Sharing>(SHARING_PATH, { noCache: true });
}

export async function putSharing(choice: SharingChoice): Promise<Sharing> {
  const saved = await apiPut<Sharing>(SHARING_PATH, choice);
  invalidate(SHARING_PATH);
  return saved;
}

/** Asked by anyone, signed in or not, so no token goes with it. */
export async function askPersona(userId: string, question: string): Promise<PublicAnswer> {
  const res = await reach(`${API}/api/public/persona/${encodeURIComponent(userId)}/ask`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question }),
  });
  if (!res.ok) throw await apiFailure(res);
  return (await res.json()) as PublicAnswer;
}
