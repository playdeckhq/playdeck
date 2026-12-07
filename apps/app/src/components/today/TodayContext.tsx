"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { calendarConnected, type ConnectionsAnswer } from "@/components/chat/SetupSteps";
import { useChat } from "@/contexts/ChatContext";
import { useDashboard } from "@/contexts/DashboardContext";
import { apiGet } from "@/lib/api";
import { getSpending, type Spending } from "@/lib/budgets";
import { CHAIN_UI } from "@/lib/chainUi";
import { getReceipts, wordsFor, type Receipt } from "@/lib/receipts";
import { getVaultStatus, type VaultStatus } from "@/lib/vault";

export interface CalendarEvent {
  title: string;
  start: string;
  all_day: boolean;
}

/** Everything Today shows that is read from the API, read once for the whole page. */
export interface TodayData {
  /** Null when the calendar cannot be read (not connected, or the read failed): nothing is said about it then. */
  events: CalendarEvent[] | null;
  /** Whether the calendar is connected, whatever became of today's events. Null when that could not be read. */
  calendarConnected: boolean | null;
  /** The record, newest first. Null when it could not be read, empty when nothing is recorded. */
  receipts: Receipt[] | null;
  /** What it settled alone under the owner's rules in the last day, refusals included. */
  handled: number;
  /** Every record written in the last day, the owner's own decisions included. */
  recorded: number;
  /** Null while the chain screens are off, or when the budgets could not be read. */
  spending: Spending | null;
  vault: VaultStatus | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const TodayContext = createContext<TodayData | null>(null);

/** Null until the first read has finished. */
export function useToday(): TodayData | null {
  return useContext(TodayContext);
}

/** A failed read is left out of what the page says, never shown as an empty day. */
function orNull<T>(read: Promise<T>, what: string): Promise<T | null> {
  return read.catch((error: unknown) => {
    console.warn(`Today: ${what} did not load.`, error);
    return null;
  });
}

async function readToday(userId: string): Promise<TodayData> {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [calendar, connections, record, spending, vault] = await Promise.all([
    orNull(
      apiGet<{ available: boolean; events: CalendarEvent[] }>(
        `/api/connections/calendar/today?tz=${encodeURIComponent(zone)}`,
      ),
      "the calendar",
    ),
    // The same read as the setup steps make, so the shared GET cache answers both with one request.
    orNull(apiGet<ConnectionsAnswer>("/api/connections/"), "the app connections"),
    orNull(getReceipts(userId), "the receipts"),
    CHAIN_UI ? orNull(getSpending(userId), "the budgets") : Promise.resolve(null),
    orNull(getVaultStatus(), "the vault's state"),
  ]);
  const receipts = record === null ? null : record.available ? record.receipts : [];
  const since = Date.now() - DAY_MS;
  const lastDay = (receipts ?? []).filter((receipt) => Date.parse(receipt.at) >= since);
  return {
    events: calendar?.available ? calendar.events : null,
    calendarConnected: connections === null ? null : calendarConnected(connections),
    receipts,
    handled: lastDay.filter((receipt) => wordsFor(receipt).group !== "you").length,
    recorded: lastDay.length,
    spending,
    vault,
  };
}

/**
 * Reads the day when the page opens and again each time the agent finishes a turn in the chat, which is when a new
 * record, spend or approval can have appeared. While a turn is running the last read stays on screen.
 */
export function TodayProvider({ children }: { children: ReactNode }) {
  const { user } = useDashboard();
  const { messages } = useChat();
  const [data, setData] = useState<TodayData | null>(null);
  const userId = user?.id;
  const working = messages.some((message) => message.streaming);

  useEffect(() => {
    if (!userId || working) return;
    let cancelled = false;
    void readToday(userId).then((read) => {
      if (!cancelled) setData(read);
    });
    return () => {
      cancelled = true;
    };
  }, [userId, working]);

  return <TodayContext.Provider value={data}>{children}</TodayContext.Provider>;
}
