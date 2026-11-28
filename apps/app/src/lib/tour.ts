/**
 * The script of the short tour a person gets the first time they reach the dashboard.
 *
 * It is about what the persona does for them, not a walk down the menu: one opening card, then four stops,
 * each pointing at the part of the sidebar where that thing happens, and a last stop that says what to do
 * next. A stop names its targets by their `data-tour` attribute; several targets are lit as one block.
 */
import { CHAIN_UI } from "./chainUi";

export type TourTone = "sun" | "coral" | "sky" | "mint";

export type TourIcon = "today" | "needs-you" | "people" | "control" | "owner";

export interface TourStep {
  /** Unique name of the stop. */
  key: string;
  /** `data-tour` attributes to light up together. Empty for a card that stands in the middle of the screen. */
  targets: string[];
  /** The serif line of the heading. */
  title: string;
  /** The plain second line of the heading. Only the opening card has one. */
  subtitle?: string;
  body: string;
  icon?: TourIcon;
  tone?: TourTone;
}

export const TOUR_WELCOME: TourStep = {
  key: "welcome",
  targets: [],
  title: "Meet your replica.",
  subtitle: "Here is a quick look around.",
  body: "Five stops, under a minute. You can leave at any point.",
};

const STOPS: TourStep[] = [
  {
    key: "today",
    targets: ["tour-nav-chat"],
    title: "Start here.",
    body: "Tell your replica what you want. It finds people worth meeting, reaches out for you and books the times.",
    icon: "today",
    tone: "sun",
  },
  {
    key: "needs-you",
    targets: ["tour-nav-inbox"],
    title: "It asks first.",
    body: "Intros, replies and decisions wait here until you say yes or no.",
    icon: "needs-you",
    tone: "coral",
  },
  {
    key: "people",
    targets: ["tour-nav-messages", "tour-nav-meetings", "tour-nav-people", "tour-nav-groups"],
    title: "It works with people.",
    body: "Its conversations, the meetings it is arranging, and the people and teams it knows.",
    icon: "people",
    tone: "sky",
  },
  {
    key: "control",
    targets: ["tour-nav-brief", "tour-nav-vault", "tour-nav-receipts"],
    title: "You stay in charge.",
    body: "Playbook is how it acts and the rules it cannot break. Vault is the apps it may use. Receipts is everything it decided.",
    icon: "control",
    tone: "mint",
  },
];

const OWNER_OPEN: TourStep = {
  key: "owner",
  targets: ["tour-user-card"],
  title: "Stand behind it.",
  body: "Other people’s replicas let yours in only when a verified owner stands behind it. It takes three steps.",
  icon: "owner",
  tone: "sun",
};

const OWNER_DONE: TourStep = {
  key: "owner",
  targets: ["tour-user-card"],
  title: "That is you.",
  body: "Your profile, your public card and sign-out live here. A verified owner already stands behind your replica.",
  icon: "owner",
  tone: "sun",
};

const OWNER_PLAIN: TourStep = {
  key: "owner",
  targets: ["tour-user-card"],
  title: "That is you.",
  body: "Your profile, your public card and sign-out live here.",
  icon: "owner",
  tone: "sun",
};

/** The opening card and the stops after it. The last stop depends on whether the owner is verified yet. */
export function getDashboardTourSteps(ownerVerified: boolean): TourStep[] {
  if (!CHAIN_UI) return [TOUR_WELCOME, ...STOPS, OWNER_PLAIN];
  return [TOUR_WELCOME, ...STOPS, ownerVerified ? OWNER_DONE : OWNER_OPEN];
}

/** Returns the platform-appropriate search shortcut label. */
export function getSearchShortcut(): string {
  if (typeof navigator === "undefined") return "⌘K";
  // navigator.platform is deprecated but has universal support and zero overhead.
  // Apple reports "MacIntel", "MacPPC", "iPhone", "iPad" — all start with "Mac" or "iP".
  const p = navigator.platform.toLowerCase();
  return p.startsWith("mac") || p.startsWith("ip") ? "⌘K" : "Ctrl+K";
}

/** Dispatched by anything that offers to replay the tour. GuidedTour listens for it. */
export const START_TOUR_EVENT = "playdeck:start-tour";

export function startGuidedTour() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(START_TOUR_EVENT));
  }
}
