"use client";

import { useEffect, useMemo, useState } from "react";
import { drawnFaceUri } from "@/components/ui/Face";
import { apiGet } from "./api";

interface PersonaStatus {
  deployed?: boolean;
  agent_id?: string;
  name?: string;
  profile?: { avatar_url?: string; picture?: string; agent_face?: string } | null;
}

export interface PersonaFace {
  name: string | null;
  /** The picture made in onboarding or set in Settings, or a drawn face picked from the persona's id. */
  src: string | null;
  /** The agent's own face when it speaks: the bust its owner picked, else one picked from its id. Never the owner's photo. */
  agentSrc: string | null;
}

/** The busts in public/avatars; the API (agent/agent_face.py FACES) refuses any other. */
export const AGENT_FACES = Array.from({ length: 8 }, (_, index) => `agent-${index + 1}`);

export const agentFaceUri = (face: string) => `/avatars/${face}.webp`;

/**
 * The persona's name and face, for every place that shows who is speaking or who is signed in. A persona with
 * no picture of its own gets a drawn face from the same set as the face maker, so no screen falls back to a
 * bare letter. The read goes through the shared GET cache, so many callers cost one request.
 */
export function usePersonaFace(userId: string | null | undefined): PersonaFace {
  const [status, setStatus] = useState<PersonaStatus | null>(null);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    apiGet<PersonaStatus>(`/api/persona/${userId}/status`)
      .then((answer) => {
        if (!cancelled) setStatus(answer);
      })
      .catch((err: unknown) => console.warn("the agent's face did not load", err));
    return () => {
      cancelled = true;
    };
  }, [userId]);

  return useMemo(() => {
    const own = status?.profile?.avatar_url || status?.profile?.picture || null;
    // The same drawing and tint the Face component gives this persona, so the sidebar and the network agree.
    const drawn = !own && status?.agent_id ? drawnFaceUri(status.agent_id, { tinted: true }) : null;
    const picked = status?.profile?.agent_face;
    const agentSrc =
      picked && AGENT_FACES.includes(picked)
        ? agentFaceUri(picked)
        : status?.agent_id
          ? drawnFaceUri(status.agent_id)
          : null;
    return { name: status?.name ?? null, src: own ?? drawn, agentSrc };
  }, [status]);
}

// A face changes only when its owner makes a new one, so one read of a public card serves for a while.
const PUBLIC_FACE_FRESH_MS = 5 * 60_000;

/**
 * The picture another persona shows on its public card, for places that know it only by agent id, such as a search
 * hit: the face its owner made or set, else their sign-in picture. Undefined while the card loads, null when it has
 * none or did not load. Read through the shared GET cache, so a persona shown twice costs one request.
 */
export function usePublicFace(agentId: string | null | undefined): string | null | undefined {
  const [face, setFace] = useState<{ agentId: string; src: string | null } | null>(null);

  useEffect(() => {
    if (!agentId) return;
    let cancelled = false;
    apiGet<{ avatar_url?: string | null }>(`/api/persona/${encodeURIComponent(agentId)}/public`, {
      freshMs: PUBLIC_FACE_FRESH_MS,
    })
      .then((card) => {
        if (!cancelled) setFace({ agentId, src: card.avatar_url || null });
      })
      .catch((err: unknown) => {
        console.warn("an agent's public face did not load", err);
        if (!cancelled) setFace({ agentId, src: null });
      });
    return () => {
      cancelled = true;
    };
  }, [agentId]);

  if (!agentId) return null;
  return face?.agentId === agentId ? face.src : undefined;
}
