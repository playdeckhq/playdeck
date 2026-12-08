import { ApiError, apiGet, apiPost } from "@/lib/api";
import type { BusyBlock } from "@/lib/meeting-parse";

/** Someone a typed name can mean. `ref` is what the server takes back; a Playdeck person's address is never sent. */
export interface SchedulerPerson {
  ref: string;
  name: string;
  source: "team" | "network" | "calendar" | "email";
  sub: string;
  email: string | null;
  avatar_url: string | null;
}

export interface PeopleAnswer {
  people: SchedulerPerson[];
  /** Whether the owner's calendar contacts were searched too: "ok", or why not. */
  calendar: string;
}

export type GuestCalendar = "ok" | "not_shared" | "no_calendar";

export interface DayAnswer {
  date: string;
  time_zone: string;
  /** Minutes since the owner's midnight when the day is today, 1440 for a past day, null for a day to come. */
  now_min: number | null;
  owner: { busy: BusyBlock[] };
  guests: { ref: string; status: GuestCalendar; busy: BusyBlock[] }[];
}

export interface BookRequest {
  title: string;
  date: string;
  start_min: number;
  duration_min: number;
  guests: string[];
  video: boolean;
  tz: string;
}

export interface BookAnswer {
  event_id: string | null;
  link: string | null;
  meet_link: string | null;
  start: string;
  end: string;
  time_zone: string;
  guests: number;
}

/** Why Google Calendar cannot be used, as the API names it (409 with a detail object). */
export type CalendarProblem = "google_not_connected" | "google_sign_in_expired" | "google_failed";

export function calendarProblemOf(error: unknown): CalendarProblem | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const body = error.body;
  if (typeof body !== "object" || body === null || !("detail" in body)) return null;
  const detail = body.detail;
  if (typeof detail !== "object" || detail === null || !("code" in detail)) return null;
  const code = detail.code;
  return code === "google_not_connected" || code === "google_sign_in_expired" || code === "google_failed" ? code : null;
}

/** The API's own words for a failure it explained (a 409's detail message, or a 400's detail), if it gave any. */
export function problemMessage(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  const body = error.body;
  if (typeof body !== "object" || body === null || !("detail" in body)) return null;
  const detail = body.detail;
  if (typeof detail === "string" && detail.trim()) return detail;
  if (typeof detail === "object" && detail !== null && "message" in detail && typeof detail.message === "string") {
    return detail.message;
  }
  return null;
}

export function browserZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function findPeople(query: string, signal?: AbortSignal): Promise<PeopleAnswer> {
  return apiGet<PeopleAnswer>(`/api/scheduler/people?${new URLSearchParams({ q: query })}`, { noCache: true, signal });
}

export function readDay(date: string, guests: string[], signal?: AbortSignal): Promise<DayAnswer> {
  const params = new URLSearchParams({ date, tz: browserZone() });
  for (const ref of guests) params.append("guests", ref);
  return apiGet<DayAnswer>(`/api/scheduler/day?${params}`, { noCache: true, signal });
}

export function bookMeeting(request: BookRequest): Promise<BookAnswer> {
  return apiPost<BookAnswer>("/api/scheduler/book", request);
}
