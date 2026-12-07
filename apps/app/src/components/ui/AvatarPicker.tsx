"use client";

import { useEffect, useState } from "react";
import { Shuffle, X } from "@/components/ui/icons";
import {
  generateAvatarDataUri,
  GROUP_STYLES,
  PERSONA_STYLES,
  type DiceBearStyleId,
} from "@/lib/dicebear";

export type AvatarPickerMode = "persona" | "group";

interface AvatarPickerProps {
  mode: AvatarPickerMode;
  seed: string;
  currentUrl?: string | null;
  onSave: (dataUri: string) => Promise<void> | void;
  onClose: () => void;
}

const WORDS: Record<AvatarPickerMode, { title: string; use: string }> = {
  persona: { title: "Choose a picture", use: "Use this picture" },
  group: { title: "Choose a team icon", use: "Use this icon" },
};

function randomSeed(): string {
  return Math.random().toString(36).slice(2, 10);
}

export default function AvatarPicker({ mode, seed: initialSeed, onSave, onClose }: AvatarPickerProps) {
  const styles = mode === "persona" ? PERSONA_STYLES : GROUP_STYLES;
  const words = WORDS[mode];
  const [selectedStyle, setSelectedStyle] = useState<DiceBearStyleId>(
    mode === "persona" ? "botttsNeutral" : "shapes",
  );
  const [seed, setSeed] = useState(() => initialSeed || randomSeed());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Listened for on the window, so Escape closes the dialog wherever the focus is.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [onClose]);

  const previewUri = generateAvatarDataUri(selectedStyle, seed);

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSave(previewUri);
      onClose();
    } catch (err) {
      console.error("saving the chosen picture failed", err);
      // What is thrown can be the server's own text (a team's settings pass it through), so it is never shown.
      setError("That did not save. Try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="you-dlg"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="you-dlg-box" role="dialog" aria-modal="true" aria-labelledby="you-pick-title">
        <div className="you-dlg-head">
          <h2 className="pd-h" id="you-pick-title">
            {words.title}
          </h2>
          <button type="button" className="pd-btn pd-btn--icon" onClick={onClose} aria-label="Close" autoFocus>
            <X size={16} aria-hidden />
          </button>
        </div>

        <img className="you-pick-preview" src={previewUri} alt="The one you have chosen" />

        <div className="you-pick-part">
          <p className="you-dlg-label" id="you-pick-style-label">
            Style
          </p>
          <div className="you-pick-styles" role="radiogroup" aria-labelledby="you-pick-style-label">
            {styles.map((style) => {
              const chosen = selectedStyle === style.id;
              return (
                <button
                  key={style.id}
                  type="button"
                  role="radio"
                  aria-checked={chosen}
                  className={chosen ? "you-pick-style is-on" : "you-pick-style"}
                  onClick={() => setSelectedStyle(style.id)}
                >
                  <img src={generateAvatarDataUri(style.id, seed)} alt="" />
                  <span>{style.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="you-pick-part">
          <label className="you-dlg-label" htmlFor="you-pick-word">
            Type any word to get a different one
          </label>
          <div className="you-pick-word">
            <span className="pd-field">
              <input
                id="you-pick-word"
                value={seed}
                onChange={(e) => setSeed(e.target.value)}
                placeholder="Type anything"
                spellCheck={false}
              />
            </span>
            <button type="button" className="pd-btn" onClick={() => setSeed(randomSeed())}>
              <Shuffle size={14} aria-hidden />
              Shuffle
            </button>
          </div>
        </div>

        {error && (
          <p className="you-dlg-fail" role="alert">
            {error}
          </p>
        )}

        <div className="you-dlg-actions">
          <button type="button" className="pd-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="pd-btn pd-btn--primary" onClick={handleSave} disabled={saving}>
            {saving ? "Saving…" : words.use}
          </button>
        </div>
      </div>
    </div>
  );
}
