"use client";

import { useEffect, useState } from "react";
import { X } from "@/components/ui/icons";
import { Avatar, Button, Input, Textarea } from "@/components/ui";

export interface PersonaDraft {
  name: string;
  bio: string;
  tags: string[];
}

interface PersonaCardFormProps {
  /** Avatar src + display-name fallback. Pass `null` to skip the avatar entirely. */
  avatar?: { src?: string | null; name?: string | null } | null;
  initialName: string;
  initialBio: string;
  initialTags: string[];
  bioPlaceholder?: string;
  italicPlaceholder?: boolean;
  onSave: (data: {
    name: string;
    bio: string;
    tags: string[];
    socials?: { linkedin: string; instagram: string; telegram: string };
  }) => Promise<void>;
  saveLabel: string;
  savingLabel?: string;
  /** Show inline `Saved` confirmation under the card on success. */
  showSaved?: boolean;
  /** Show LinkedIn / Instagram / Telegram inputs (used in onboarding). */
  showSocials?: boolean;
  /** One screen's worth: the avatar sits beside the name, the links fold away, the button is in the card. */
  compact?: boolean;
  initialSocials?: { linkedin?: string; instagram?: string; telegram?: string };
  /** Called with the fields as they stand, untrimmed, whenever one changes (for a live preview beside the form). */
  onDraftChange?: (draft: PersonaDraft) => void;
}

/**
 * The persona card editor used on S3 (onboarding) and S15 (settings → You).
 * Avatar + inline-editable name + bio + interest tags + a single save button.
 */
export default function PersonaCardForm({
  avatar,
  initialName,
  initialBio,
  initialTags,
  bioPlaceholder = "Tell me what you're working on",
  italicPlaceholder = true,
  onSave,
  saveLabel,
  savingLabel = "Saving…",
  showSaved = false,
  showSocials = false,
  compact = false,
  initialSocials,
  onDraftChange,
}: PersonaCardFormProps) {
  const [name, setName] = useState(initialName);
  const [bio, setBio] = useState(initialBio);
  const [tagInput, setTagInput] = useState("");
  const [tags, setTags] = useState<string[]>(initialTags);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [linkedin, setLinkedin] = useState(initialSocials?.linkedin ?? "");
  const [instagram, setInstagram] = useState(initialSocials?.instagram ?? "");
  const [telegram, setTelegram] = useState(initialSocials?.telegram ?? "");

  // Re-seed when the parent's initials change (e.g., after a fresh fetch).
  useEffect(() => setName(initialName), [initialName]);
  useEffect(() => setBio(initialBio), [initialBio]);
  useEffect(() => setTags(initialTags), [initialTags]);

  // Reported from an effect rather than the handlers because the fields are also re-seeded from the props above,
  // and the preview has to show what the form holds either way.
  useEffect(() => onDraftChange?.({ name, bio, tags }), [name, bio, tags, onDraftChange]);

  const commitTag = () => {
    const v = tagInput.trim();
    if (!v) return;
    // "Rust" and "rust" are one interest to the person and to search.
    if (tags.some((t) => t.toLowerCase() === v.toLowerCase())) {
      setTagInput("");
      return;
    }
    setTags([...tags, v]);
    setTagInput("");
  };

  const removeTag = (t: string) => setTags(tags.filter((x) => x !== t));

  const handleSave = async () => {
    if (!name.trim()) {
      setError("Give me a name to go by.");
      return;
    }
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      await onSave({
        name: name.trim(),
        bio: bio.trim(),
        tags,
        ...(showSocials
          ? { socials: { linkedin: linkedin.trim(), instagram: instagram.trim(), telegram: telegram.trim() } }
          : {}),
      });
      if (showSaved) {
        setSaved(true);
        setTimeout(() => setSaved(false), 2200);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save that.");
    } finally {
      setSaving(false);
    }
  };

  const socialFields = showSocials && (
    <>
      <div className="field-row">
        <span className="row-label">LinkedIn</span>
        <Input value={linkedin} onChange={(e) => setLinkedin(e.target.value)}
          placeholder="linkedin.com/in/you" disabled={saving} />
      </div>
      <div className="field-row">
        <span className="row-label">Instagram</span>
        <Input value={instagram} onChange={(e) => setInstagram(e.target.value)}
          placeholder="@yourhandle" disabled={saving} />
      </div>
      <div className="field-row">
        <span className="row-label">Telegram</span>
        <Input value={telegram} onChange={(e) => setTelegram(e.target.value)}
          placeholder="@yourhandle" disabled={saving} />
      </div>
    </>
  );

  const saveButton = (
    <Button onClick={handleSave} disabled={saving}>
      {saving ? savingLabel : saveLabel}
    </Button>
  );

  return (
    <div className={compact ? "persona-form persona-form--compact" : "persona-form"}>
      {avatar !== null && !compact && (
        <Avatar
          size="xl"
          src={avatar?.src ?? null}
          name={avatar?.name ?? name}
          variant="accent"
          className="stage-avatar"
        />
      )}

      <div className="persona-card">
        <div className={compact ? "field-row field-row--with-avatar" : "field-row"}>
          {avatar !== null && compact && (
            <Avatar size="lg" src={avatar?.src ?? null} name={name || avatar?.name || "You"} variant="ink" />
          )}
          <span className="field-row-main">
            <span className="row-label">Name</span>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Your name"
              disabled={saving}
            />
          </span>
        </div>
        <div className="field-row">
          <span className="row-label">How I&apos;ll describe you</span>
          <Textarea
            value={bio}
            onChange={(e) => setBio(e.target.value)}
            placeholder={bioPlaceholder}
            className={italicPlaceholder ? "italic-placeholder" : ""}
            maxLength={200}
            rows={compact ? 2 : 3}
            disabled={saving}
          />
        </div>
        <div className="field-row">
          <span className="row-label">What you&apos;re into</span>
          <div className="tag-row">
            {tags.map((t) => (
              <span key={t} className="tag" style={{ gap: 6 }}>
                {t}
                <button
                  type="button"
                  onClick={() => removeTag(t)}
                  style={{
                    display: "inline-flex",
                    background: "transparent",
                    color: "inherit",
                    padding: 0,
                  }}
                  aria-label={`Remove ${t}`}
                  disabled={saving}
                >
                  <X size={12} strokeWidth={1.5} />
                </button>
              </span>
            ))}
            <input
              className="tag-input"
              value={tagInput}
              onChange={(e) => setTagInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === ",") {
                  e.preventDefault();
                  commitTag();
                }
              }}
              onBlur={commitTag}
              placeholder={tags.length === 0 ? "Type one and press Enter" : "Add another…"}
              disabled={saving}
            />
          </div>
        </div>
        {showSocials && compact && (
          <details className="persona-links">
            <summary>Add your links, optional</summary>
            <div className="persona-links-fields">{socialFields}</div>
          </details>
        )}
        {showSocials && !compact && socialFields}
        {compact && (
          <div className="persona-card-foot">
            {error ? <p className="persona-form-error">{error}</p> : <span />}
            {saveButton}
          </div>
        )}
      </div>

      {!compact && error && (
        <p className="body-s" style={{ color: "var(--danger)", marginTop: 12 }}>
          {error}
        </p>
      )}

      {!compact && (
        <div style={{ marginTop: 20, display: "flex", flexDirection: "column", alignItems: "center", gap: 8 }}>
          {saveButton}
          {saved && (
            <span className="caption" style={{ color: "var(--success)" }}>
              Saved.
            </span>
          )}
        </div>
      )}
    </div>
  );
}
