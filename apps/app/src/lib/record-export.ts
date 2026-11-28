/**
 * The owner's record of decisions, to hand to someone else: the receipt chain as JSON, or the same as a page.
 * Shaped for the EU AI Act's logging article; the backend is services/api/api/record_export.py.
 */
import { apiFailure, authFetch } from "./api";

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

export type RecordForm = "json" | "html";

function fileNameOf(res: Response, form: RecordForm): string {
  // The quoted name in `attachment; filename="playdeck-record-2026-11-22.json"`.
  const named = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") ?? "");
  return named ? named[1] : `playdeck-record-${new Date().toISOString().slice(0, 10)}.${form}`;
}

/** Fetch the record and hand it to the browser as a download. Rejects with words fit to show. */
export async function downloadRecord(form: RecordForm): Promise<void> {
  const res = await authFetch(`${API_BASE}/api/account/record.${form}`, { method: "GET", cache: "no-store" });
  if (!res.ok) throw await apiFailure(res);
  const url = URL.createObjectURL(await res.blob());
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = fileNameOf(res, form);
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}
