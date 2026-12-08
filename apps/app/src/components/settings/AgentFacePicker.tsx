"use client";

import { useState } from "react";
import { Check } from "@/components/ui/icons";
import { apiPut, invalidate } from "@/lib/api";
import { AGENT_FACES, agentFaceUri, usePersonaFace } from "@/lib/persona-face";

/**
 * The owner picks the face their agent speaks with in chat, apart from their own photo on the card. A pick shows at
 * once; one that did not save puts the old face back and says so.
 */
export function AgentFacePicker({ userId }: { userId: string }) {
  const loaded = usePersonaFace(userId).agentSrc;
  const [picked, setPicked] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = picked ?? loaded;

  async function pick(face: string) {
    const src = agentFaceUri(face);
    if (src === current || saving) return;
    const before = picked;
    setPicked(src);
    setSaving(true);
    setError(null);
    try {
      await apiPut(`/api/persona/${encodeURIComponent(userId)}/agent-face`, { face });
      invalidate(`/api/persona/${userId}/status`);
    } catch (cause) {
      console.error("saving the agent's picture failed", cause);
      setPicked(before);
      setError("That picture did not save. Try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="you-agent-face">
      <h3 className="you-h3">Your agent&apos;s picture</h3>
      <p className="you-sub">Your agent speaks with this face in chat. Your own picture stays on your card.</p>
      <div className="you-agent-faces" role="radiogroup" aria-label="Your agent's picture">
        {AGENT_FACES.map((face, index) => {
          const chosen = agentFaceUri(face) === current;
          return (
            <button
              key={face}
              type="button"
              role="radio"
              aria-checked={chosen}
              aria-label={`Picture ${index + 1}`}
              disabled={saving}
              onClick={() => void pick(face)}
            >
              <img src={agentFaceUri(face)} alt="" width={52} height={52} />
              {chosen && <Check size={13} aria-hidden />}
            </button>
          );
        })}
      </div>
      {error && (
        <p className="you-line you-line--fail" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
