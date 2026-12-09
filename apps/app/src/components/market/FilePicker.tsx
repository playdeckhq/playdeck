"use client";

import { useEffect, useState } from "react";
import { ChevronLeft, File, Folder } from "@/components/ui/icons";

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

/**
 * Pick one file from the agent's workspace, folder by folder. Nothing is copied here: the API takes the file from
 * the agent's computer when the listing is saved or the work is delivered.
 */
export function FilePicker({ value, onPick }: { value: string | null; onPick: (file: PickedFile | null) => void }) {
  const [path, setPath] = useState(WORKSPACE);
  const [listing, setListing] = useState<{ path: string; turn: number; rows: FileRow[]; problem: string | null } | null>(null);
  const [turn, setTurn] = useState(0);

  useEffect(() => {
    let cancelled = false;
    listFolder(path)
      .then((answer) => {
        if (!cancelled) setListing({ path, turn, ...workspaceRows(answer) });
      })
      .catch((cause: unknown) => {
        if (!cancelled) setListing({ path, turn, rows: [], problem: messageOf(cause) });
      });
    return () => {
      cancelled = true;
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
      {!loading && listing.problem && (
        <p className="mk-error" role="alert">
          {listing.problem}{" "}
          <button type="button" className="mk-link-btn" onClick={() => setTurn((count) => count + 1)}>
            Try again
          </button>
        </p>
      )}
      {!loading && !listing.problem && listing.rows.length === 0 && (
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
