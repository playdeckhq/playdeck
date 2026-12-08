"use client";

import { useMemo, useState, type CSSProperties } from "react";
import { Flame, Search, Sparkles, TrendingUp } from "@/components/ui/icons";

import {
  compact,
  HOOK_TYPES,
  median,
  OUTLIER_MULTIPLE,
  percent,
  PLATFORM_NAMES,
  SAMPLE_CREATORS,
  SAMPLE_HOOKS,
  SAMPLE_MENTIONS,
  SAMPLE_TRACKING,
  SAMPLE_TRENDS,
  scoreCreator,
  type Creator,
  type CreatorScore,
  type HookType,
  type Platform,
  type Sentiment,
} from "@/lib/creators";

import styles from "./creators.module.css";

const PLATFORM_HUE: Record<Platform, string> = {
  tiktok: "#d63f7a",
  youtube: "#d9412f",
  instagram: "#9a4fd6",
  x: "#4b4a5a",
  reddit: "#e2632b",
  linkedin: "#2f6fc4",
};

export function PlatformTag({ platform }: { platform: Platform }) {
  return (
    <span className={styles.platform} style={{ "--plat": PLATFORM_HUE[platform] } as CSSProperties}>
      {PLATFORM_NAMES[platform]}
    </span>
  );
}

export const avatarSrc = (picture: number) => `/avatars/agent-${picture}.webp`;

export function ScoreRing({ score, size = 46 }: { score: number; size?: number }) {
  const stroke = 4;
  const radius = (size - stroke) / 2;
  const around = 2 * Math.PI * radius;
  const hue = score >= 70 ? "var(--tone-green)" : score >= 50 ? "var(--tone-amber)" : "#e0564c";
  return (
    <div className={styles.ring} style={{ width: size, height: size }} aria-label={`Score ${score} of 100`}>
      <svg width={size} height={size} aria-hidden>
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="var(--v2-dent)" strokeWidth={stroke} />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke={hue}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={`${(score / 100) * around} ${around}`}
        />
      </svg>
      <span>{score}</span>
    </div>
  );
}

// ── Creators ────────────────────────────────────────────────────────

interface Scored {
  creator: Creator;
  score: CreatorScore;
}

export function rankedCreators(): Scored[] {
  return SAMPLE_CREATORS.map((creator) => ({ creator, score: scoreCreator(creator) })).sort(
    (a, b) => b.score.total - a.score.total,
  );
}

export function CreatorsTab() {
  const ranked = useMemo(() => rankedCreators(), []);
  const [query, setQuery] = useState("");
  const [platform, setPlatform] = useState<Platform | null>(null);
  const [chosenId, setChosenId] = useState(ranked[0].creator.id);

  const words = query.trim().toLowerCase();
  const shown = ranked.filter(
    ({ creator }) =>
      (platform === null || creator.platform === platform) &&
      (words === "" || `${creator.name} ${creator.handle} ${creator.topic}`.toLowerCase().includes(words)),
  );
  const platforms = [...new Set(ranked.map(({ creator }) => creator.platform))];
  const chosen = ranked.find(({ creator }) => creator.id === chosenId) ?? ranked[0];

  return (
    <div className={styles.split}>
      <section className={styles.panel} aria-label="Creators, best fit first">
        <div className={styles.panelHead}>
          <label className={styles.search}>
            <Search size={15} aria-hidden />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Name, handle or topic"
              aria-label="Search creators"
            />
          </label>
          <div className={styles.chips}>
            <button
              type="button"
              className={`pd-chip${platform === null ? " is-on" : ""}`}
              onClick={() => setPlatform(null)}
            >
              All
            </button>
            {platforms.map((each) => (
              <button
                key={each}
                type="button"
                className={`pd-chip${platform === each ? " is-on" : ""}`}
                onClick={() => setPlatform(platform === each ? null : each)}
              >
                {PLATFORM_NAMES[each]}
              </button>
            ))}
          </div>
        </div>
        <ul className={styles.list}>
          {shown.map(({ creator, score }) => (
            <li key={creator.id}>
              <button
                type="button"
                className={styles.row}
                aria-pressed={creator.id === chosen.creator.id}
                onClick={() => setChosenId(creator.id)}
              >
                <img className={styles.avatar} src={avatarSrc(creator.avatar)} alt="" width={40} height={40} />
                <span className={styles.who}>
                  <strong>{creator.name}</strong>
                  <span>
                    {creator.handle} · {creator.topic}
                  </span>
                </span>
                <span className={styles.stat}>
                  <b>{compact(creator.followers)}</b>
                  <small>followers</small>
                </span>
                <span className={styles.stat}>
                  <b>{percent(score.engagementRate)}</b>
                  <small>engagement</small>
                </span>
                <ScoreRing score={score.total} />
              </button>
            </li>
          ))}
          {shown.length === 0 && <li className={styles.note}>No creator here matches that.</li>}
        </ul>
      </section>
      <CreatorDetail {...chosen} />
    </div>
  );
}

function CreatorDetail({ creator, score }: Scored) {
  const views = creator.posts.map((post) => post.views);
  const top = Math.max(...views, 1);
  const middle = median(views);
  return (
    <aside className={`${styles.panel} ${styles.detail}`} aria-label={`Why ${creator.name} scored ${score.total}`}>
      <div className={styles.detailTop}>
        <img className={styles.avatar} src={avatarSrc(creator.avatar)} alt="" width={64} height={64} />
        <div>
          <h2 className={styles.detailName}>{creator.name}</h2>
          <div className={styles.detailMeta}>
            <PlatformTag platform={creator.platform} />
            <span>{creator.handle}</span>
            <span>{compact(creator.followers)} followers</span>
          </div>
        </div>
        <div className={styles.bigScore}>
          <b>{score.total}</b>
          <small>of 100</small>
        </div>
      </div>

      <ul className={styles.parts}>
        {score.parts.map((part) => (
          <li key={part.label}>
            <div className={styles.partTop}>
              <span>{part.label}</span>
              <b>
                {part.points} / {part.of}
              </b>
            </div>
            <div className={styles.track}>
              <div className={styles.fill} style={{ width: `${(part.points / part.of) * 100}%` }} />
            </div>
            <span className={styles.partWhy}>{part.why}</span>
          </li>
        ))}
      </ul>

      <p className={styles.sectionLabel}>Last {views.length} posts</p>
      <div className={styles.bars} role="img" aria-label={`Views of the last posts; the usual is ${compact(middle)}`}>
        {creator.posts.toReversed().map((post, index) => (
          <i
            key={index}
            className={post.views >= middle * OUTLIER_MULTIPLE ? styles.out : undefined}
            style={{ height: `${(post.views / top) * 100}%` }}
            title={`${compact(post.views)} views`}
          />
        ))}
        <span className={styles.medianLine} style={{ bottom: `${(middle / top) * 100}%` }} />
      </div>
      <p className={styles.barsNote}>
        Dashed line: their usual {compact(middle)} views. Bright bars reached {OUTLIER_MULTIPLE}x that or more.
      </p>

      <p className={styles.sectionLabel}>In their comments</p>
      <p className={styles.note}>
        {creator.suspectViews && <span className={styles.flag}>Some views look bought. </span>}
        {creator.commentNote}
      </p>
    </aside>
  );
}

// ── Mentions ────────────────────────────────────────────────────────

const MOODS: Sentiment[] = ["positive", "neutral", "negative"];

function agoWords(minutes: number): string {
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return `${hours} h ago`;
}

export function MentionsTab() {
  const names = [SAMPLE_TRACKING.you, ...SAMPLE_TRACKING.competitors];
  const [about, setAbout] = useState<string | null>(null);
  const shown = SAMPLE_MENTIONS.filter((mention) => about === null || mention.about === about);

  return (
    <>
      <section className={styles.panel} aria-label="Share of voice today">
        <div className={styles.voice}>
          {names.map((name) => {
            const theirs = SAMPLE_MENTIONS.filter((mention) => mention.about === name);
            const reach = theirs.reduce((sum, mention) => sum + mention.authorFollowers, 0);
            return (
              <button
                key={name}
                type="button"
                className={styles.voiceItem}
                data-you={name === SAMPLE_TRACKING.you}
                aria-pressed={about === name}
                onClick={() => setAbout(about === name ? null : name)}
                style={{ textAlign: "left" }}
              >
                <strong>{name === SAMPLE_TRACKING.you ? `${name} (you)` : name}</strong>
                <span className={styles.voiceNums}>
                  <b>{theirs.length}</b> mentions · {compact(reach)} reach
                </span>
                <span className={styles.moods} aria-label="Positive, neutral and negative">
                  {MOODS.map((mood) => (
                    <span
                      key={mood}
                      style={{
                        width: `${theirs.length ? (theirs.filter((m) => m.sentiment === mood).length / theirs.length) * 100 : 0}%`,
                      }}
                    />
                  ))}
                </span>
              </button>
            );
          })}
        </div>
      </section>
      <section className={styles.panel} aria-label="Mentions, newest first">
        <ul className={styles.feed}>
          {shown.map((mention) => (
            <li key={mention.id} className={styles.mention}>
              <span className={styles.dot} data-mood={mention.sentiment} aria-label={mention.sentiment} />
              <div>
                <div className={styles.mentionTop}>
                  <strong>{mention.author}</strong>
                  <span>{compact(mention.authorFollowers)} followers</span>
                  <PlatformTag platform={mention.platform} />
                  <span className={styles.about}>{mention.about}</span>
                  <span>{agoWords(mention.minutesAgo)}</span>
                </div>
                <p className={styles.mentionText}>{mention.text}</p>
                {mention.draftReply && (
                  <div className={styles.draft}>
                    <small>Reply your agent drafted. It waits in Needs you for your yes.</small>
                    {mention.draftReply}
                  </div>
                )}
              </div>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

// ── Trends ──────────────────────────────────────────────────────────

export function TrendsTab() {
  const groups = [
    { forYou: true, title: "Fits you", icon: Sparkles },
    { forYou: false, title: "Also rising", icon: TrendingUp },
  ];
  return (
    <div className={styles.columns}>
      {groups.map((group) => (
        <section key={group.title} className={styles.column} data-for-you={group.forYou} aria-label={group.title}>
          <h2 className={styles.columnTitle}>
            <group.icon size={17} aria-hidden />
            {group.title}
          </h2>
          {SAMPLE_TRENDS.filter((trend) => trend.forYou === group.forYou).map((trend) => (
            <article key={trend.id} className={styles.trend}>
              <div className={styles.trendTop}>
                <PlatformTag platform={trend.platform} />
                <span>
                  {compact(trend.volume)} {trend.multiple === null ? "posts" : "views"}
                </span>
                {trend.multiple !== null && <span className={styles.multiple}>{trend.multiple}x usual</span>}
              </div>
              <h3>{trend.title}</h3>
              <p>{trend.why}</p>
            </article>
          ))}
        </section>
      ))}
    </div>
  );
}

// ── Hooks ───────────────────────────────────────────────────────────

export function HooksTab() {
  const [type, setType] = useState<HookType | null>(null);
  const types = [...new Set(SAMPLE_HOOKS.map((hook) => hook.type))];
  const shown = SAMPLE_HOOKS.filter((hook) => type === null || hook.type === type);
  return (
    <>
      <div className={styles.chips}>
        <button type="button" className={`pd-chip${type === null ? " is-on" : ""}`} onClick={() => setType(null)}>
          All kinds
        </button>
        {types.map((each) => (
          <button
            key={each}
            type="button"
            className={`pd-chip${type === each ? " is-on" : ""}`}
            onClick={() => setType(type === each ? null : each)}
          >
            {HOOK_TYPES[each]}
          </button>
        ))}
      </div>
      <div className={styles.hooks}>
        {shown.map((hook) => (
          <article key={hook.id} className={styles.hook}>
            <p className={styles.hookLine}>&ldquo;{hook.line}&rdquo;</p>
            <div className={styles.hookFoot}>
              <span className={styles.hookType}>{HOOK_TYPES[hook.type]}</span>
              <PlatformTag platform={hook.platform} />
              <span>{hook.creator}</span>
              <span>
                <Flame size={13} aria-hidden /> {compact(hook.views)} views,{" "}
                {Math.round((hook.views / hook.creatorMedian) * 10) / 10}x their usual
              </span>
            </div>
          </article>
        ))}
      </div>
    </>
  );
}
