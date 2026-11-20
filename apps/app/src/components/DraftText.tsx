"use client";

import { useId } from "react";

import type { DraftField, DraftValues } from "@/lib/drafts";

interface DraftTextProps {
  fields: readonly DraftField[];
  values: DraftValues;
  /** When set, the draft is shown as fields the owner can change. */
  onChange?: (key: string, value: string) => void;
  disabled?: boolean;
}

/** A drafted mail, post or message: read as written, or open for the owner to change before approving. */
export default function DraftText({ fields, values, onChange, disabled }: DraftTextProps) {
  const id = useId();

  if (!onChange) {
    return (
      <div className="vc-draft">
        {fields.map((field) =>
          values[field.key] ? (
            <p key={field.key} className={field.short ? "vc-draft-short" : "vc-draft-long"}>
              {values[field.key]}
            </p>
          ) : null,
        )}
      </div>
    );
  }

  return (
    <div className="vc-draft vc-draft--editing">
      {fields.map((field) => {
        const fieldId = `${id}-${field.key}`;
        return (
          <div key={field.key} className="vc-draft-field">
            <label htmlFor={fieldId}>{field.label}</label>
            {field.short ? (
              <input
                id={fieldId}
                type="text"
                value={values[field.key] ?? ""}
                onChange={(e) => onChange(field.key, e.target.value)}
                disabled={disabled}
              />
            ) : (
              <textarea
                id={fieldId}
                value={values[field.key] ?? ""}
                onChange={(e) => onChange(field.key, e.target.value)}
                disabled={disabled}
                rows={Math.min(14, Math.max(4, (values[field.key] ?? "").split("\n").length + 1))}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}
