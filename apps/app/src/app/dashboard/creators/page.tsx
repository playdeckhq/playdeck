"use client";

import { useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Play } from "@/components/ui/icons";

import { SAMPLE_TRACKING } from "@/lib/creators";

import { CreatorsTab, HooksTab, MentionsTab, TrendsTab } from "./parts";
import { SampleRun } from "./SampleRun";
import styles from "./creators.module.css";

const TABS = [
  { id: "creators", label: "Creators", lead: `Creators in ${SAMPLE_TRACKING.topic}, scored on their own public numbers. Pick one to see why.` },
  { id: "mentions", label: "Mentions", lead: `Who is talking about you and about ${SAMPLE_TRACKING.competitors.join(", ")}. Replies wait for your yes.` },
  { id: "trends", label: "Trends", lead: "What is rising in your corner today, and a line from your agent on why each one fits you." },
  { id: "hooks", label: "Hooks", lead: "Opening lines of posts that reached far more people than their creator usually does." },
] as const;

type TabId = (typeof TABS)[number]["id"];

const isTab = (value: string | null): value is TabId => TABS.some((tab) => tab.id === value);

/**
 * /dashboard/creators: creators to work with, mentions of the owner and their competitors, what is trending and the
 * hooks behind it. It shows sample data until a social data source is connected, and says so.
 */
export default function CreatorsPage() {
  const router = useRouter();
  const asked = useSearchParams().get("view");
  const tab: TabId = isTab(asked) ? asked : "creators";
  const [watching, setWatching] = useState(false);

  const choose = (next: TabId) => router.replace(`/dashboard/creators?view=${next}`, { scroll: false });

  const current = TABS.find((each) => each.id === tab) ?? TABS[0];

  return (
    <div className={styles.page}>
      <div className={styles.bar}>
        <div className="pd-seg" role="tablist" aria-label="What to show">
          {TABS.map((each) => (
            <button
              key={each.id}
              type="button"
              role="tab"
              aria-selected={each.id === tab}
              className={each.id === tab ? "is-on" : undefined}
              onClick={() => choose(each.id)}
            >
              {each.label}
            </button>
          ))}
        </div>
        <span className={styles.sample}>Sample data</span>
        <button
          type="button"
          className={`pd-btn pd-btn--primary ${styles.watch}`}
          onClick={() => setWatching(true)}
          disabled={watching}
        >
          <Play size={14} aria-hidden />
          Watch your agent find them
        </button>
      </div>

      {watching && <SampleRun onClose={() => setWatching(false)} />}

      <p className={styles.lead}>
        {current.lead} These are made-up examples; your own appear here once a social data source is connected.
      </p>

      <div role="tabpanel" aria-label={current.label} style={{ display: "contents" }}>
        {tab === "creators" && <CreatorsTab />}
        {tab === "mentions" && <MentionsTab />}
        {tab === "trends" && <TrendsTab />}
        {tab === "hooks" && <HooksTab />}
      </div>
    </div>
  );
}
