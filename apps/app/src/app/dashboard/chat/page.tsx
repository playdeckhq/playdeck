"use client";

import ChatInterface from "@/components/chat/ChatInterface";
import { TodayProvider } from "@/components/today/TodayContext";
import { TodayHero, TodayStats } from "@/components/today/TodayHead";
import TodaySide from "@/components/today/TodaySide";

/**
 * Today: the day and the chat with the agent on the left, what waits and how the agent stands on the right. The
 * dashboard shell has already checked sign-in and onboarding, so by the time this renders the owner has an agent.
 */
export default function HomePage() {
  return (
    <TodayProvider>
      <div className="today">
        <div className="today-main">
          <TodayHero />
          <TodayStats />
          <ChatInterface />
        </div>
        <TodaySide />
      </div>
    </TodayProvider>
  );
}
