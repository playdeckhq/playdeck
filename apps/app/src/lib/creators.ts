/**
 * Creators, mentions, trends and hooks: what the agent finds about the owner's corner of social media.
 *
 * Until a social data source is connected the app shows SAMPLE data, and every screen that uses it says so. The
 * people, handles, posts and numbers below are made up. The shapes follow the data a social data source returns
 * (profiles with follower counts, recent posts with views and engagement, search results, trending lists,
 * transcripts), so the screens do not change when real data replaces the sample.
 */

export type Platform = "tiktok" | "youtube" | "instagram" | "x" | "reddit" | "linkedin";

export const PLATFORM_NAMES: Record<Platform, string> = {
  tiktok: "TikTok",
  youtube: "YouTube",
  instagram: "Instagram",
  x: "X",
  reddit: "Reddit",
  linkedin: "LinkedIn",
};

/** One recent post of a creator, as its platform counts it. */
export interface CreatorPost {
  views: number;
  likes: number;
  comments: number;
  shares: number;
}

export interface Creator {
  id: string;
  name: string;
  handle: string;
  platform: Platform;
  followers: number;
  topic: string;
  /** Their last posts, newest first. The score reads only these. */
  posts: CreatorPost[];
  /** Posts a week over the last month. */
  postsPerWeek: number;
  /** A fake-view check said a share of their views looks bought. */
  suspectViews: boolean;
  /** What the agent noticed in their comments, in one line. */
  commentNote: string;
  /** Avatar picture from public/avatars (the app's own busts, never a real face). */
  avatar: number;
}

/** One part of a creator's score: what it measures, the points it gave out of its share, and why. */
export interface ScorePart {
  label: string;
  points: number;
  of: number;
  why: string;
}

export interface CreatorScore {
  total: number;
  parts: ScorePart[];
  medianViews: number;
  engagementRate: number;
  outlierShare: number;
}

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** A post counts as an outlier when it reached this many times the creator's median views. */
export const OUTLIER_MULTIPLE = 3;

/**
 * The Playdeck score, 0 to 100, from public numbers only. No platform or data source gives a score, so this is the
 * app's own formula, and the card shows each part so the owner can see why a creator scored as they did:
 *  - Engagement (40): likes, comments and shares per view. 12% or more gets full points; most accounts sit at 2-6%.
 *  - Reach for their size (25): median views over followers. As many views per post as followers gets full points,
 *    because an audience that actually sees the posts matters more than its size.
 *  - Steady posting (15): three posts a week or more gets full points.
 *  - Breakouts (10): the share of posts at OUTLIER_MULTIPLE times the median or more; one in four gets full points.
 *  - Real views (10): all ten unless a fake-view check flagged the account.
 */
export function scoreCreator(creator: Creator): CreatorScore {
  const views = creator.posts.map((post) => post.views);
  const medianViews = median(views);
  const totalViews = views.reduce((sum, value) => sum + value, 0);
  const actions = creator.posts.reduce((sum, post) => sum + post.likes + post.comments + post.shares, 0);
  const engagementRate = totalViews > 0 ? actions / totalViews : 0;
  const reachRatio = creator.followers > 0 ? medianViews / creator.followers : 0;
  const outliers = medianViews > 0 ? views.filter((value) => value >= medianViews * OUTLIER_MULTIPLE).length : 0;
  const outlierShare = views.length > 0 ? outliers / views.length : 0;

  const capped = (value: number, full: number, of: number) => Math.round(Math.min(1, value / full) * of);
  const parts: ScorePart[] = [
    {
      label: "Engagement",
      points: capped(engagementRate, 0.12, 40),
      of: 40,
      why: `${percent(engagementRate)} of viewers like, comment or share`,
    },
    {
      label: "Reach for their size",
      points: capped(reachRatio, 1, 25),
      of: 25,
      why: `A typical post reaches ${percent(reachRatio)} of their followers`,
    },
    {
      label: "Steady posting",
      points: capped(creator.postsPerWeek, 3, 15),
      of: 15,
      why: `${creator.postsPerWeek} posts a week`,
    },
    {
      label: "Breakouts",
      points: capped(outlierShare, 0.25, 10),
      of: 10,
      why: `${outliers} of ${views.length} posts reached ${OUTLIER_MULTIPLE}x their usual views`,
    },
    {
      label: "Real views",
      points: creator.suspectViews ? 0 : 10,
      of: 10,
      why: creator.suspectViews ? "A fake-view check flagged some views" : "No sign of bought views",
    },
  ];
  return {
    total: parts.reduce((sum, part) => sum + part.points, 0),
    parts,
    medianViews,
    engagementRate,
    outlierShare,
  };
}

export function percent(share: number): string {
  const value = share * 100;
  return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10}%`;
}

/** 1234 -> "1.2k", 1250000 -> "1.3M". */
export function compact(value: number): string {
  if (value >= 1_000_000) return `${Math.round(value / 100_000) / 10}M`;
  if (value >= 1_000) return `${Math.round(value / 100) / 10}k`;
  return String(value);
}

export type Sentiment = "positive" | "neutral" | "negative";

export interface Mention {
  id: string;
  /** Who it names: the owner or one of the competitors they track. */
  about: string;
  platform: Platform;
  author: string;
  authorFollowers: number;
  text: string;
  sentiment: Sentiment;
  likes: number;
  /** Minutes before the sample's "now". */
  minutesAgo: number;
  /** A reply the agent drafted, waiting for the owner's yes. Only on mentions of the owner. */
  draftReply?: string;
}

export interface Trend {
  id: string;
  platform: Platform;
  title: string;
  /** What the agent wrote on why it fits the owner. */
  why: string;
  /** Views or posts, as the platform counts it. */
  volume: number;
  /** How many times its creator's usual views it reached, for posts; null for a topic. */
  multiple: number | null;
  forYou: boolean;
}

export type HookType = "question" | "promise" | "contrarian" | "story" | "number" | "stunt";

export const HOOK_TYPES: Record<HookType, string> = {
  question: "Question",
  promise: "Promise",
  contrarian: "Contrarian",
  story: "Story",
  number: "Number",
  stunt: "Stunt",
};

export interface Hook {
  id: string;
  platform: Platform;
  creator: string;
  /** The opening line, from the post's transcript. */
  line: string;
  type: HookType;
  views: number;
  creatorMedian: number;
}

// ── The sample ──────────────────────────────────────────────────────

/** What the sample's owner sells and who they watch. */
export const SAMPLE_TRACKING = {
  you: "Alex Morgan",
  topic: "newsletter and email design",
  competitors: ["Mailcraft", "Inkpost", "Sendloom"],
};

const posts = (...rows: [number, number, number, number][]): CreatorPost[] =>
  rows.map(([views, likes, comments, shares]) => ({ views, likes, comments, shares }));

export const SAMPLE_CREATORS: Creator[] = [
  {
    id: "c1",
    name: "Maya Lindqvist",
    handle: "@inboxcraft.maya",
    platform: "tiktok",
    followers: 48_200,
    topic: "Email layout teardowns",
    posts: posts([41_000, 3_900, 210, 380], [28_500, 2_400, 160, 190], [152_000, 14_800, 920, 2_100], [33_000, 2_900, 140, 260], [36_400, 3_100, 175, 240], [30_100, 2_500, 120, 170], [118_000, 11_200, 640, 1_500], [29_800, 2_300, 110, 150]),
    postsPerWeek: 4,
    suspectViews: false,
    commentNote: "Designers ask her for templates; many tag their team.",
    avatar: 2,
  },
  {
    id: "c2",
    name: "Jonah Reyes",
    handle: "@jonahwrites",
    platform: "youtube",
    followers: 86_500,
    topic: "Growing a paid newsletter",
    posts: posts([22_000, 1_300, 240, 90], [19_400, 1_100, 180, 60], [25_800, 1_500, 260, 110], [21_100, 1_200, 200, 70], [64_000, 4_100, 610, 380], [18_700, 1_000, 150, 50]),
    postsPerWeek: 1.5,
    suspectViews: false,
    commentNote: "Long, thoughtful comments from people running newsletters.",
    avatar: 5,
  },
  {
    id: "c3",
    name: "Priya Okafor",
    handle: "@pixelpost.studio",
    platform: "instagram",
    followers: 132_000,
    topic: "Email design inspiration",
    posts: posts([9_800, 640, 22, 30], [11_200, 700, 18, 26], [8_900, 520, 15, 20], [10_400, 610, 21, 28], [9_100, 560, 17, 19], [12_000, 720, 25, 33]),
    postsPerWeek: 5,
    suspectViews: true,
    commentNote: "Mostly emoji comments; a few look like the same accounts each time.",
    avatar: 4,
  },
  {
    id: "c4",
    name: "Sam Whitaker",
    handle: "@samsendsit",
    platform: "x",
    followers: 21_400,
    topic: "Deliverability tips",
    posts: posts([14_000, 420, 96, 110], [9_200, 260, 51, 64], [48_000, 1_900, 330, 520], [11_800, 330, 70, 85], [10_100, 290, 58, 70], [12_600, 360, 74, 92]),
    postsPerWeek: 6,
    suspectViews: false,
    commentNote: "Other senders reply with their own numbers; good-natured threads.",
    avatar: 1,
  },
  {
    id: "c5",
    name: "Lena Hartmann",
    handle: "@lena.designs.mail",
    platform: "tiktok",
    followers: 9_800,
    topic: "Newsletter design for small shops",
    posts: posts([7_400, 820, 61, 95], [12_900, 1_500, 110, 160], [6_800, 700, 48, 70], [31_000, 3_600, 240, 410], [8_100, 860, 57, 88], [7_700, 790, 50, 81]),
    postsPerWeek: 3,
    suspectViews: false,
    commentNote: "Shop owners asking how to start; she answers most of them.",
    avatar: 3,
  },
  {
    id: "c6",
    name: "Theo Marchetti",
    handle: "@theo.copy",
    platform: "linkedin",
    followers: 15_600,
    topic: "Email copy that converts",
    posts: posts([6_100, 210, 64, 18], [5_400, 180, 52, 12], [7_200, 260, 81, 22], [5_900, 190, 55, 15]),
    postsPerWeek: 2,
    suspectViews: false,
    commentNote: "Marketers from agencies; a few hiring posts in the replies.",
    avatar: 6,
  },
  {
    id: "c7",
    name: "Ruby Castellano",
    handle: "@rubyreads.letters",
    platform: "youtube",
    followers: 4_300,
    topic: "Reviewing other people's newsletters",
    posts: posts([3_900, 360, 88, 40], [5_100, 470, 120, 55], [2_800, 250, 61, 22], [14_600, 1_400, 330, 190], [3_300, 290, 70, 31]),
    postsPerWeek: 1,
    suspectViews: false,
    commentNote: "Writers asking her to review theirs next.",
    avatar: 8,
  },
  {
    id: "c8",
    name: "Kai Nakamura",
    handle: "@kai.ships.mail",
    platform: "tiktok",
    followers: 210_000,
    topic: "Email marketing trends",
    posts: posts([24_000, 900, 40, 60], [19_800, 760, 31, 44], [21_500, 820, 36, 51], [18_200, 700, 28, 39], [22_700, 860, 38, 55], [20_400, 790, 33, 47]),
    postsPerWeek: 7,
    suspectViews: true,
    commentNote: "Large account, quiet comments; reach has dropped since spring.",
    avatar: 7,
  },
];

export const SAMPLE_MENTIONS: Mention[] = [
  {
    id: "m1",
    about: "Alex Morgan",
    platform: "x",
    author: "@hollyships",
    authorFollowers: 12_400,
    text: "Alex Morgan's booking page for design studios saved me two days of back-and-forth this week. Clients just pick a slot.",
    sentiment: "positive",
    likes: 184,
    minutesAgo: 38,
    draftReply: "Thank you, Holly. Glad the slots did the talking. Tell me what you would add next.",
  },
  {
    id: "m2",
    about: "Mailcraft",
    platform: "reddit",
    author: "u/templatehoarder",
    authorFollowers: 2_100,
    text: "Mailcraft raised prices again. Anyone moved off it? Looking for something lighter for a two-person studio.",
    sentiment: "negative",
    likes: 96,
    minutesAgo: 95,
  },
  {
    id: "m3",
    about: "Alex Morgan",
    platform: "linkedin",
    author: "Dana Okoro",
    authorFollowers: 5_800,
    text: "Shout-out to Alex Morgan for the clearest onboarding email I have read this year.",
    sentiment: "positive",
    likes: 61,
    minutesAgo: 210,
    draftReply: "That means a lot, Dana. Happy to share how it was put together.",
  },
  {
    id: "m4",
    about: "Inkpost",
    platform: "x",
    author: "@growthnotes",
    authorFollowers: 48_000,
    text: "Inkpost's new template editor is quietly the best release in email tools this month.",
    sentiment: "positive",
    likes: 412,
    minutesAgo: 260,
  },
  {
    id: "m5",
    about: "Alex Morgan",
    platform: "reddit",
    author: "u/quietfounder",
    authorFollowers: 900,
    text: "Tried Alex Morgan's tool. Nice, but I could not find how to change the reminder email.",
    sentiment: "neutral",
    likes: 14,
    minutesAgo: 330,
    draftReply: "Fair point. It sits under Settings, Reminders, and it should be easier to find. Thanks for saying so.",
  },
  {
    id: "m6",
    about: "Sendloom",
    platform: "tiktok",
    author: "@studio.notes",
    authorFollowers: 31_000,
    text: "Comparing Sendloom and Mailcraft for client newsletters, part one.",
    sentiment: "neutral",
    likes: 2_300,
    minutesAgo: 480,
  },
  {
    id: "m7",
    about: "Mailcraft",
    platform: "x",
    author: "@deliverdan",
    authorFollowers: 7_300,
    text: "Mailcraft outage again this morning. Third time this month.",
    sentiment: "negative",
    likes: 233,
    minutesAgo: 610,
  },
];

export const SAMPLE_TRENDS: Trend[] = [
  {
    id: "t1",
    platform: "tiktok",
    title: "\"Rate my welcome email\" stitches",
    why: "People post their welcome emails for feedback. A teardown of one would show your eye for layout.",
    volume: 2_400_000,
    multiple: null,
    forYou: true,
  },
  {
    id: "t2",
    platform: "x",
    title: "#PlainTextEmails",
    why: "Senders argue plain text beats designed emails. You can answer with numbers from your studio.",
    volume: 18_400,
    multiple: null,
    forYou: true,
  },
  {
    id: "t3",
    platform: "youtube",
    title: "I rebuilt a famous newsletter in one hour",
    why: "Reached 9x its creator's usual views. The format fits a tool demo.",
    volume: 184_000,
    multiple: 9.2,
    forYou: true,
  },
  {
    id: "t4",
    platform: "reddit",
    title: "r/Emailmarketing: what is your open rate really?",
    why: "Honest numbers threads draw your buyers. A short reply with yours would be seen.",
    volume: 1_260,
    multiple: null,
    forYou: false,
  },
  {
    id: "t5",
    platform: "instagram",
    title: "Before and after inbox makeovers",
    why: "Carousel format; works with screenshots you already have.",
    volume: 96_000,
    multiple: 4.1,
    forYou: false,
  },
  {
    id: "t6",
    platform: "linkedin",
    title: "Agencies dropping retainers for flat-fee newsletters",
    why: "Your studio clients are in this conversation.",
    volume: 3_900,
    multiple: null,
    forYou: false,
  },
];

export const SAMPLE_HOOKS: Hook[] = [
  {
    id: "h1",
    platform: "tiktok",
    creator: "@inboxcraft.maya",
    line: "This email made $40k and it has exactly one image.",
    type: "number",
    views: 152_000,
    creatorMedian: 34_700,
  },
  {
    id: "h2",
    platform: "youtube",
    creator: "@jonahwrites",
    line: "Stop sending a welcome email. Send this instead.",
    type: "contrarian",
    views: 64_000,
    creatorMedian: 21_100,
  },
  {
    id: "h3",
    platform: "x",
    creator: "@samsendsit",
    line: "Why do your emails land in Promotions? It is not the words.",
    type: "question",
    views: 48_000,
    creatorMedian: 11_900,
  },
  {
    id: "h4",
    platform: "tiktok",
    creator: "@lena.designs.mail",
    line: "I redesigned a bakery's newsletter and their orders doubled. Here is the before.",
    type: "story",
    views: 31_000,
    creatorMedian: 7_900,
  },
  {
    id: "h5",
    platform: "youtube",
    creator: "@rubyreads.letters",
    line: "By the end of this video your newsletter will be shorter and better.",
    type: "promise",
    views: 14_600,
    creatorMedian: 3_900,
  },
  {
    id: "h6",
    platform: "tiktok",
    creator: "@inboxcraft.maya",
    line: "I sent the same email to 1,000 people with two subject lines. Watch.",
    type: "stunt",
    views: 118_000,
    creatorMedian: 34_700,
  },
];
