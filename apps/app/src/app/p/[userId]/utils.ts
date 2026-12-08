export interface PublicPersona {
  name: string;
  agent_id: string;
  agent_handle?: string | null;
  description: string;
  capabilities: string[];
  avatar_url?: string | null;
  title?: string | null;
  organization?: string | null;
  location?: string | null;
  visibility?: {
    publicProfile?: boolean;
    calendar?: boolean;
    chat?: boolean;
    contact?: boolean;
  };
  /** Who stands behind the persona on Concordium, as the API last read it. Absent from an older API. */
  owner?: {
    verified: boolean;
    switched_off: boolean;
    network?: string | null;
    badge?: string | null;
    account?: string | null;
  };
  /** The painting the owner picked for the card (card-styles.ts). Absent from an older API, or before any pick. */
  card_style?: string | null;
}

/** Whether a card takes questions. "unknown" is a reading that failed, which says nothing about the owner's choice. */
export type AskState = "open" | "closed" | "unknown";

export function normalizeAvatar(url: string | null | undefined): string | null {
  if (!url) return null;
  return url
    .replace(/=s\d+-c$/, "=s256-c")
    .replace(/\/s\d+-c\//, "/s256-c/");
}

export function hashHue(input: string): number {
  let h = 0;
  for (let i = 0; i < input.length; i++) {
    h = (h * 31 + input.charCodeAt(i)) & 0xffffffff;
  }
  return Math.abs(h) % 360;
}

export function initials(name?: string | null) {
  const parts = (name || "You").trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return (parts[0]?.slice(0, 2) || "Y").toUpperCase();
}

export function buildSubline(persona: PublicPersona) {
  const role = [persona.title, persona.organization].filter(Boolean).join(" at ");
  return [role, persona.location].filter(Boolean).join(" - ");
}
