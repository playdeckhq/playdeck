/**
 * The owner's schedule of briefs: when the persona writes to them on Telegram unasked.
 * The backend serves it at /api/briefs (services/api/api/briefs.py).
 */
import { apiGet, apiPost, apiPut } from "./api";

export type BriefKind = "morning" | "nudges" | "evening";

export interface BriefSlot {
  on: boolean;
  /** The hour of the owner's day, 0 to 23, in `BriefSettings.time_zone`. */
  hour: number;
}

export interface BriefSchedule {
  paused: boolean;
  morning: BriefSlot;
  nudges: BriefSlot;
  evening: BriefSlot;
}

export interface BriefSettings extends BriefSchedule {
  telegram_linked: boolean;
  /** The zone the hours are in. Null until the owner has chatted in the app; no brief is sent before then. */
  time_zone: string | null;
}

export const BRIEF_KINDS: BriefKind[] = ["morning", "nudges", "evening"];

export function getBriefSettings(): Promise<BriefSettings> {
  return apiGet<BriefSettings>("/api/briefs/", { noCache: true });
}

export function saveBriefSchedule(schedule: BriefSchedule): Promise<BriefSettings> {
  return apiPut<BriefSettings>("/api/briefs/", schedule);
}

/**
 * The night window: the local hours in which the persona drafts replies and prepares meeting notes for the next
 * day. It never sends, books or pays. `start` and `end` are hours of the day, 0 to 23, and never the same hour.
 */
export interface NightWindow {
  on: boolean;
  start: number;
  end: number;
}

export function getNight(): Promise<NightWindow> {
  return apiGet<NightWindow>("/api/briefs/night", { noCache: true });
}

export function saveNight(night: NightWindow): Promise<NightWindow> {
  return apiPut<NightWindow>("/api/briefs/night", night);
}

/** Write a morning brief now and send it to the owner's own Telegram. */
export async function sendBriefNow(): Promise<void> {
  await apiPost<{ sent: boolean }>("/api/briefs/test", {});
}
