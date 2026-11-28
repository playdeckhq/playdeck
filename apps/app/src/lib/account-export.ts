/**
 * Taking everything out: one JSON file with what the persona keeps about its owner.
 * The backend serves it at /api/account/export (services/api/api/account_export.py).
 */
import { apiFailure, authFetch } from "./api";

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

function fileNameOf(res: Response): string {
  const header = res.headers.get("Content-Disposition") ?? "";
  // The quoted name in `attachment; filename="playdeck-export-2026-11-21.json"`.
  const named = /filename="([^"]+)"/.exec(header);
  if (named) return named[1];
  // A proxy that hides the header still gets the name the API gives: the day in UTC.
  return `playdeck-export-${new Date().toISOString().slice(0, 10)}.json`;
}

/** Fetch the export and hand it to the browser as a download. Rejects with words fit to show. */
export async function downloadEverything(): Promise<void> {
  const res = await authFetch(`${API_BASE}/api/account/export`, { method: "GET", cache: "no-store" });
  if (!res.ok) throw await apiFailure(res);
  const url = URL.createObjectURL(await res.blob());
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = fileNameOf(res);
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}
