/**
 * One chat turn with the owner's agent, read as it streams: the same call the chat screen makes
 * (`POST /api/chat/stream`, services/api/api/chat.py), for a screen that needs the tool events and not the bubbles.
 */
import { apiFailure, apiPost, authFetch } from "./api";
import type { StreamEvent } from "./agent-desktop";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

/**
 * The whole frames in `buffer` as events, and what is left of it. A frame ends with a blank line and carries its
 * JSON on `data: ` lines; a frame that is not JSON is skipped, since one bad frame should not end the answer.
 */
export function framesOf(buffer: string): { events: StreamEvent[]; rest: string } {
  const events: StreamEvent[] = [];
  let rest = buffer;
  let end = rest.indexOf("\n\n");
  while (end !== -1) {
    const frame = rest.slice(0, end);
    rest = rest.slice(end + 2);
    const data = frame
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => line.slice(6))
      .join("\n");
    if (data !== "") {
      try {
        const parsed: unknown = JSON.parse(data);
        if (parsed !== null && typeof parsed === "object" && typeof (parsed as StreamEvent).type === "string") {
          events.push(parsed as StreamEvent);
        }
      } catch (cause) {
        console.error("a frame of the answer was not JSON and was skipped", cause);
      }
    }
    end = rest.indexOf("\n\n");
  }
  return { events, rest };
}

export interface TurnOptions {
  message: string;
  /** Null starts a new conversation; the `done` event names the one the API made. */
  conversationId: string | null;
  signal: AbortSignal;
  onEvent: (event: StreamEvent) => void;
}

/** Sends one message and calls `onEvent` for each event until the answer ends. Throws when the API refuses it. */
export async function streamTurn({ message, conversationId, signal, onEvent }: TurnOptions): Promise<void> {
  const res = await authFetch(`${API}/api/chat/stream`, {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message,
      conversation_id: conversationId,
      time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    }),
  });
  if (!res.ok) throw await apiFailure(res);
  if (!res.body) throw new Error("The answer did not arrive. Try again.");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const read = framesOf(buffer + decoder.decode(value, { stream: true }));
    buffer = read.rest;
    read.events.forEach(onEvent);
  }
}

/** The owner's answer to something the agent staged: a mail, or a step in its browser. */
export function decideApproval(approvalId: string, decision: "approve" | "decline"): Promise<unknown> {
  return apiPost(`/api/approvals/${encodeURIComponent(approvalId)}/decide`, { decision });
}
