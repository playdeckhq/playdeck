"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Palette } from "@/components/ui/icons";
import { authFetch, apiFailure } from "@/lib/api";
import { CARD_STYLES, type CardStyle } from "./card-styles";
import styles from "./card.module.css";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

/**
 * The owner's own control on their card: pick the painting that heads it. The card changes at once; the pick is kept
 * on the agent, so every visitor sees it. A pick that did not save puts the old look back and says so.
 */
export function CardStylePicker({
  userId,
  current,
  onPick,
}: {
  userId: string;
  current: CardStyle;
  onPick: (style: CardStyle) => void;
}) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);

  // Closing on a click elsewhere or on Escape needs the document's own events: the panel cannot see them.
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (box.current && !box.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  async function pick(next: CardStyle) {
    if (next.id === current.id || saving) return;
    const before = current;
    onPick(next);
    setSaving(true);
    setError(null);
    try {
      const res = await authFetch(`${API}/api/persona/${encodeURIComponent(userId)}/card-style`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ style: next.id }),
      });
      if (!res.ok) throw await apiFailure(res);
    } catch (cause) {
      console.error("saving the card style failed", cause);
      onPick(before);
      setError("That look did not save. Try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={styles.styler} ref={box}>
      <button
        type="button"
        className={styles.stylerButton}
        aria-expanded={open}
        aria-controls="card-styles"
        onClick={() => setOpen((value) => !value)}
      >
        <Palette size={16} aria-hidden />
        Card style
      </button>
      {open && (
        <div id="card-styles" className={styles.stylerPanel}>
          <p className={styles.stylerTitle}>Pick the picture for your card</p>
          <div className={styles.stylerGrid} role="radiogroup" aria-label="Card style">
            {CARD_STYLES.map((style) => {
              const chosen = style.id === current.id;
              return (
                <button
                  key={style.id}
                  type="button"
                  role="radio"
                  aria-checked={chosen}
                  className={styles.stylerOption}
                  disabled={saving}
                  onClick={() => void pick(style)}
                >
                  <img src={style.small} alt="" width={360} height={240} />
                  <span>
                    {chosen && <Check size={14} aria-hidden />}
                    {style.label}
                  </span>
                </button>
              );
            })}
          </div>
          <p className={styles.stylerNote}>Everyone who opens your card sees the one you pick.</p>
          {error && (
            <p className={styles.error} role="alert">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
