"use client";

import { useState } from "react";

interface DeleteAccountModalProps {
  personaName: string;
  deleting: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

export default function DeleteAccountModal({
  personaName,
  deleting,
  error,
  onCancel,
  onConfirm,
}: DeleteAccountModalProps) {
  const [typed, setTyped] = useState("");
  const canConfirm = typed.trim() === personaName && !deleting;

  return (
    <div
      className="you-dlg"
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") onCancel();
      }}
    >
      <div className="you-dlg-box" role="dialog" aria-modal="true" aria-labelledby="you-delete-title">
        <h2 className="pd-h" id="you-delete-title">
          Delete your account?
        </h2>
        <p className="you-dlg-text">
          This removes everything: your playbook, your conversations and your scheduled meetings. It cannot
          be undone.
        </p>
        <p className="you-dlg-text">
          You can sign in again later with the same account, but you will start fresh with a new identity.
        </p>
        <label className="you-dlg-field">
          <span className="you-dlg-label">
            Type <b>{personaName}</b> to confirm
          </span>
          <span className="pd-field">
            <input
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              placeholder={personaName}
              autoFocus
              disabled={deleting}
            />
          </span>
        </label>
        {error && (
          <p className="you-dlg-fail" role="alert">
            {error}
          </p>
        )}
        <div className="you-dlg-actions">
          <button type="button" className="pd-btn" onClick={onCancel} disabled={deleting}>
            Keep my account
          </button>
          <button type="button" className="pd-btn you-dlg-danger" onClick={onConfirm} disabled={!canConfirm}>
            {deleting ? "Deleting…" : "Delete account"}
          </button>
        </div>
      </div>
    </div>
  );
}
