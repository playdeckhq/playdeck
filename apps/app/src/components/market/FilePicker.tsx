"use client";

import { useEffect, useState } from "react";
import { ChevronLeft, File, Folder, Upload } from "@/components/ui/icons";

import { WaitLine } from "@/components/ui/DotGrid";
import { WORKSPACE, type FileRow } from "@/lib/agent-desktop";
import { listFolder } from "@/lib/agent-console";
import { messageOf } from "@/lib/concordium";
import { childPath, parentPath, sizeWords, workspaceRows } from "@/lib/market";

export interface PickedFile {
  path: string;
  name: string;
  bytes: number;
}

// Listing a folder wakes the agent's computer when it sleeps, and a computer that is off never answers in time for
// a form. Past this the picker stops waiting and offers the upload instead.
const LIST_TIMEOUT_MS = 12_000;

interface Listed {
  path: string;
  turn: number;
  rows: FileRow[];
  problem: string | null;
  /** The computer did not answer in time. */
  off: boolean;
}

/**
 * Pick one file from the agent's workspace, folder by folder. Nothing is copied here: the API takes the file from
 * the agent's computer when the listing is saved or the work is delivered. When the computer does not answer, or
 * refuses, `onUpload` (when given) offers a file from this computer instead.
 */
export function FilePicker({
  value,
  onPick,
  onUpload,
}: {
  value: string | null;
  onPick: (file: PickedFile | null) => void;
  onUpload?: () => void;
}) {
  const [path, setPath] = useState(WORKSPACE);
  const [listing, setListing] = useState<Listed | null>(null);
  const [turn, setTurn] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let timedOut = false;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, LIST_TIMEOUT_MS);
    listFolder(path, controller.signal)
      .then((answer) => {
        if (!cancelled) setListing({ path, turn, off: false, ...workspaceRows(answer) });
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setListing({ path, turn, rows: [], off: timedOut, problem: timedOut ? null : messageOf(cause) });
      })
      .finally(() => window.clearTimeout(timer));
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [path, turn]);

  const loading = listing === null || listing.path !== path || listing.turn !== turn;
  const up = parentPath(path);

  return (
    <div className="mk-files">
      <div className="mk-files-bar">
        <button type="button" className="mk-icon-btn" disabled={up === null} onClick={() => up && setPath(up)} aria-label="Up one folder">
          <ChevronLeft size={16} aria-hidden="true" />
        </button>
        <span className="mk-files-path">{path}</span>
      </div>
      {loading && <WaitLine label="Opening your agent's files…" />}
      {!loading && listing.off && (
        <div className="mk-files-off" role="status">
          <p>
            <b>Your agent&apos;s computer is off.</b> {onUpload ? "Upload the file here instead." : "Try again in a minute."}
          </p>
          <div className="mk-move-row">
            {onUpload && (
              <button type="button" className="pd-btn pd-btn--primary" onClick={onUpload}>
                <Upload size={16} aria-hidden="true" />
                Upload from this computer
              </button>
            )}
            <button type="button" className="pd-btn mk-btn-soft" onClick={() => setTurn((count) => count + 1)}>
              Try again
            </button>
          </div>
        </div>
      )}
      {!loading && listing.problem && (
        <div className="mk-files-off" role="alert">
          <p className="mk-files-problem">{listing.problem}</p>
          <div className="mk-move-row">
            {onUpload && (
              <button type="button" className="pd-btn pd-btn--primary" onClick={onUpload}>
                <Upload size={16} aria-hidden="true" />
                Upload from this computer
              </button>
            )}
            <button type="button" className="pd-btn mk-btn-soft" onClick={() => setTurn((count) => count + 1)}>
              Try again
            </button>
          </div>
        </div>
      )}
      {!loading && !listing.problem && !listing.off && listing.rows.length === 0 && (
        <p className="mk-field-note">This folder is empty. Ask your agent to make or save the file first.</p>
      )}
      {!loading && listing.rows.length > 0 && (
        <ul className="mk-files-list">
          {listing.rows.map((row) => {
            const full = childPath(path, row.name);
            const picked = value === full;
            return (
              <li key={row.name}>
                <button
                  type="button"
                  aria-pressed={row.kind === "file" ? picked : undefined}
                  onClick={() =>
                    row.kind === "folder" ? setPath(full) : onPick(picked ? null : { path: full, name: row.name, bytes: row.bytes })
                  }
                >
                  {row.kind === "folder" ? <Folder size={17} aria-hidden="true" /> : <File size={17} aria-hidden="true" />}
                  <span>{row.name}</span>
                  {row.kind === "file" && <small>{sizeWords(row.bytes)}</small>}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
