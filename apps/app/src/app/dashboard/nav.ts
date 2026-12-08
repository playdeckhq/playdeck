/**
 * The app's pages as the sidebar lists them: name, address, icon and colour. The top bar reads the same list, so a
 * page wears one icon and one colour everywhere.
 */
import {
  BookOpen,
  Bot,
  CalendarClock,
  CalendarDays,
  Compass,
  Globe,
  Inbox,
  ListChecks,
  Lightbulb,
  LockKeyhole,
  Mail,
  MessagesSquare,
  Plug,
  ReceiptText,
  PlugZap,
  Settings,
  Sun,
  UserSearch,
  Users,
  WalletCards,
  type IconComponent,
} from "@/components/ui/icons";
import { CHAIN_UI } from "@/lib/chainUi";

/** The colour of a page's tile in the sidebar. The names and values are the replica's (globals.css, --tone-*). */
export type Tone = "amber" | "blue" | "green" | "pink" | "violet" | "teal" | "slate";

export type NavItem = {
  href: string;
  label: string;
  icon: IconComponent;
  /** Left out for a page that has no row in the sidebar. */
  tone?: Tone;
  badge?: "inbox" | "meetings";
  tourId?: string;
  /** A page that exists only for the chain. */
  chainOnly?: boolean;
};

// The pages carry the names the product is shown with on playdeck.co. Their addresses keep the
// names they were built under, so links people have saved still open.
export const PERSONA_NAV: NavItem[] = [
  { href: "/dashboard/chat",     label: "Today",         icon: Sun,            tone: "violet", tourId: "tour-nav-chat"     },
  { href: "/dashboard/inbox",    label: "Needs you",     icon: Inbox,          tone: "amber",  badge: "inbox",    tourId: "tour-nav-inbox"    },
  { href: "/dashboard/messages", label: "Conversations", icon: MessagesSquare, tone: "blue",   tourId: "tour-nav-messages" },
  { href: "/dashboard/meetings", label: "Calendar",      icon: CalendarDays,   tone: "green",  badge: "meetings", tourId: "tour-nav-meetings" },
  { href: "/dashboard/people",   label: "Network",       icon: Compass,        tone: "pink",   tourId: "tour-nav-people"   },
  { href: "/dashboard/creators", label: "Creators",      icon: UserSearch,     tone: "violet" },
  { href: "/dashboard/bring",    label: "Bring your agent", icon: PlugZap, tone: "amber", chainOnly: true },
  { href: "/dashboard/groups",   label: "Teams",         icon: Users,          tone: "blue",   tourId: "tour-nav-groups"   },
];

export const YOU_NAV: NavItem[] = [
  { href: "/dashboard/brief",    label: "Playbook", icon: BookOpen,    tone: "teal",   tourId: "tour-nav-brief"    },
  { href: "/dashboard/vault",    label: "Vault",    icon: LockKeyhole, tone: "blue",   tourId: "tour-nav-vault"    },
  { href: "/dashboard/wallet",   label: "Spending", icon: WalletCards, tone: "green",  tourId: "tour-nav-wallet", chainOnly: true },
  { href: "/dashboard/agent",    label: "Your agent", icon: Bot,       tone: "pink",   chainOnly: true },
  { href: "/dashboard/receipts", label: "Receipts", icon: ReceiptText, tone: "violet", tourId: "tour-nav-receipts" },
  { href: "/dashboard/learned",  label: "What I learned", icon: Lightbulb, tone: "amber" },
];

// Not in the sidebar: each lives inside another page. Search still finds them by name.
export const FOUND_BY_SEARCH: NavItem[] = [
  { href: "/dashboard/inbox?view=todos",  label: "To-dos",          icon: ListChecks },
  { href: "/dashboard/settings/pages",    label: "Published pages", icon: Globe      },
  { href: "/dashboard/settings/apps",     label: "Other AI apps",   icon: Plug       },
  { href: "/dashboard/agent/schedules",   label: "Schedules",       icon: CalendarClock, chainOnly: true },
  { href: "/dashboard/agent/mail",        label: "Agent mail",      icon: Mail,          chainOnly: true },
];

/** The chain's pages stay out of the sidebar and out of search while the chain screens are off. */
export const onScreen = (item: NavItem) => CHAIN_UI || !item.chainOnly;

export const SETTINGS_NAV: NavItem = {
  href: "/dashboard/settings",
  label: "Settings",
  icon: Settings,
  tone: "slate",
  tourId: "tour-you-settings",
};
