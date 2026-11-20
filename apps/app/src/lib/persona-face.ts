"use client";

import { useEffect, useMemo, useState } from "react";
import { createAvatar } from "@dicebear/core";
import { notionists } from "@dicebear/collection";
import { apiGet } from "./api";

interface PersonaStatus {
  deployed?: boolean;
  agent_id?: string;
  name?: string;
  profile?: { avatar_url?: string; picture?: string } | null;
}

export interface PersonaFace {
  name: string | null;
  /** The picture made in onboarding or set in Settings, or a drawn face picked from the persona's id. */
  src: string | null;
}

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
      .catch((err: unknown) => console.warn("the persona's face did not load", err));
    return () => {
      cancelled = true;
    };
  }, [userId]);

  return useMemo(() => {
    const own = status?.profile?.avatar_url || status?.profile?.picture || null;
    const drawn =
      !own && status?.agent_id
        ? createAvatar(notionists, { seed: status.agent_id, backgroundColor: ["dfe6ff"] }).toDataUri()
        : null;
    return { name: status?.name ?? null, src: own ?? drawn };
  }, [status]);
}
