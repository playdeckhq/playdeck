"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import Link from "next/link";
import {
  BadgeCheck,
  ShieldAlert,
  BookOpen,
  CalendarDays,
  Compass,
  Globe,
  Inbox,
  ListChecks,
  LockKeyhole,
  LogOut,
  Menu,
  MessagesSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  ReceiptText,
  Search,
  Settings,
  Share2,
  Sun,
  Users,
  X,
  type LucideIcon,
} from "lucide-react";
import { DashboardProvider, useDashboard } from "@/contexts/DashboardContext";
import {
  DashboardActivityProvider,
  useDashboardActivity,
} from "@/contexts/DashboardActivityContext";
import { ChatProvider } from "@/contexts/ChatContext";
import TaskToasts from "@/components/TaskToasts";
import { Monogram, Avatar, BootLoader, type BootStage } from "@/components/ui";
import { stepToPath } from "@/lib/onboarding";
import AppTopBar from "@/components/AppTopBar";
import TodayPanel from "@/components/TodayPanel";
import { usePersonaFace } from "@/lib/persona-face";
import { useDesignScale } from "@/lib/design-scale";
import GuidedTour from "@/components/GuidedTour";
import { getSearchShortcut } from "@/lib/tour";

type NavItem = {
  href: string;
  label: string;
  icon: LucideIcon;
  badge?: "inbox" | "meetings";
  tourId?: string;
};

// The pages carry the names the product is shown with on playdeck.co. Their addresses keep the
// names they were built under, so links people have saved still open.
const PERSONA_NAV: NavItem[] = [
  { href: "/dashboard/chat",     label: "Today",         icon: Sun,            tourId: "tour-nav-chat"     },
  { href: "/dashboard/inbox",    label: "Needs you",     icon: Inbox,          badge: "inbox",    tourId: "tour-nav-inbox"    },
  { href: "/dashboard/messages", label: "Conversations", icon: MessagesSquare, tourId: "tour-nav-messages" },
  { href: "/dashboard/meetings", label: "Calendar",      icon: CalendarDays,   badge: "meetings", tourId: "tour-nav-meetings" },
  { href: "/dashboard/people",   label: "Network",       icon: Compass,        tourId: "tour-nav-people"   },
  { href: "/dashboard/groups",   label: "Teams",         icon: Users,          tourId: "tour-nav-groups"   },
];

const YOU_NAV: NavItem[] = [
  { href: "/dashboard/brief",    label: "Playbook", icon: BookOpen,    tourId: "tour-nav-brief"    },
  { href: "/dashboard/vault",    label: "Vault",    icon: LockKeyhole, tourId: "tour-nav-vault"    },
  { href: "/dashboard/receipts", label: "Receipts", icon: ReceiptText, tourId: "tour-nav-receipts" },
];

// Not in the sidebar: each lives inside another page. Search still finds them by name.
const FOUND_BY_SEARCH: NavItem[] = [
  { href: "/dashboard/inbox?view=todos",  label: "To-dos",          icon: ListChecks },
  { href: "/dashboard/settings/pages",    label: "Published pages", icon: Globe      },
  { href: "/dashboard/settings/apps",     label: "Other AI apps",   icon: Plug       },
];

const SETTINGS_NAV: NavItem = {
  href: "/dashboard/settings",
  label: "Settings",
  icon: Settings,
  tourId: "tour-you-settings",
};

function DashboardShell({ children }: { children: React.ReactNode }) {
  const {
    user,
    loading,
    onboardingStep,
    onboardingLoading,
    personaLoading,
    knownOnboarded,
    ownerVerified,
    handleLogout,
  } = useDashboard();
  const pathname = usePathname();
  const router = useRouter();
  const { counts } = useDashboardActivity();
  const face = usePersonaFace(user?.id);
  useDesignScale();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchShortcut = useMemo(() => getSearchShortcut(), []);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    if (typeof window === "undefined") return false;
    try {
      const saved = window.localStorage.getItem("playdeck:sidebar-collapsed");
      return saved === "1";
    } catch {
      return false;
    }
  });

  useEffect(() => {
    try {
      window.localStorage.setItem(
        "playdeck:sidebar-collapsed",
        sidebarCollapsed ? "1" : "0",
      );
    } catch {
      /* localStorage unavailable */
    }
  }, [sidebarCollapsed]);

  useEffect(() => {
    if (!loading && !onboardingLoading && onboardingStep && onboardingStep !== "done") {
      router.replace(stepToPath(onboardingStep));
    }
  }, [loading, onboardingLoading, onboardingStep, router]);

  // ⌘K / Ctrl+K — focus sidebar search, expand sidebar if collapsed
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        if (sidebarCollapsed) setSidebarCollapsed(false);
        setTimeout(() => searchInputRef.current?.focus(), 60);
      }
      if (e.key === "Escape" && searchQuery) {
        setSearchQuery("");
        searchInputRef.current?.blur();
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [sidebarCollapsed, searchQuery]);

  const ALL_NAV = useMemo(() => [...PERSONA_NAV, ...YOU_NAV, SETTINGS_NAV, ...FOUND_BY_SEARCH], []);

  const searchResults = useMemo(() => {
    const q = searchQuery.toLowerCase().trim();
    if (!q) return [];
    return ALL_NAV.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.href.toLowerCase().includes(q),
    );
  }, [searchQuery, ALL_NAV]);

  // Returning, already-onboarded users (cached) only wait on the fast local
  // auth check — the shell renders immediately and the persona/calendar fetches
  // (+ the onboarding-redirect effect) reconcile in the background. First-time /
  // un-onboarded users keep the protective full-screen loader until status
  // resolves, so they never flash the dashboard before the onboarding redirect.
  const stillBooting =
    loading ||
    (!knownOnboarded &&
      (onboardingLoading ||
        (onboardingStep !== null && onboardingStep !== "done")));

  if (stillBooting) {
    let stage: BootStage = "signin";
    if (!loading && user) {
      if (personaLoading) stage = "persona";
      else if (onboardingLoading) stage = "accounts";
      else stage = "ready";
    }
    return <BootLoader stage={stage} />;
  }

  const displayName =
    user?.user_metadata?.full_name ||
    user?.user_metadata?.name ||
    user?.email?.split("@")[0] ||
    "You";

  // The face made in onboarding stands for the owner too, so the sidebar shows it before any sign-in photo.
  const avatarUrl =
    face.src || user?.user_metadata?.avatar_url || user?.user_metadata?.picture || null;

  const renderItem = (item: NavItem) => {
    const Icon = item.icon;
    const isActive =
      pathname === item.href || pathname.startsWith(item.href + "/");
    const badgeCount =
      item.badge === "inbox"
        ? counts.inboxAction
        : item.badge === "meetings"
          ? counts.meetingsAction
          : 0;
    return (
      <Link
        key={item.href}
        href={item.href}
        onClick={() => setSidebarOpen(false)}
        className={`nav-item ${isActive ? "active" : ""}`}
        aria-current={isActive ? "page" : undefined}
        data-tour={item.tourId}
      >
        <span className="nav-icon"><Icon /></span>
        <span className="nav-label">{item.label}</span>
        {badgeCount > 0 && (
          <span className="nav-count" aria-label={`${badgeCount} pending`}>
            {badgeCount > 99 ? "99+" : badgeCount}
          </span>
        )}
      </Link>
    );
  };

  const onToday = pathname === "/dashboard/chat" || pathname.startsWith("/dashboard/chat/");
  const showRail = onToday;

  return (
    <div
      className={`app-shell-v2 ${showRail ? "" : "no-rail"} ${
        sidebarCollapsed ? "sidebar-collapsed" : ""
      }`}
    >
      <div className="mobile-header">
        <button
          className="menu-btn"
          onClick={() => setSidebarOpen(true)}
          aria-label="Open menu"
        >
          <Menu size={20} strokeWidth={1.5} />
        </button>
        <div className="brand-left">
          <Monogram size="sm" />
          <span className="brand-text">playdeck</span>
        </div>
      </div>

      {sidebarOpen && (
        <div
          className="mobile-overlay open"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      <aside className={`app-sidebar ${sidebarOpen ? "open" : ""}`}>
        <div className="brand">
          <Link
            href="/dashboard/chat"
            className="brand-left"
            style={{ textDecoration: "none", color: "inherit", cursor: "pointer" }}
          >
            <Monogram size="sm" />
            <span className="brand-text">playdeck</span>
          </Link>
          <button
            type="button"
            className="collapse-btn"
            aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
            onClick={() => {
              setSidebarOpen(false);
              setSidebarCollapsed((c) => !c);
            }}
          >
            {sidebarCollapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
          </button>
        </div>

        <div className="sidebar-body">
          <div className="sidebar-search-wrap">
            <label
              className="sidebar-search"
              aria-label="Search"
              title={sidebarCollapsed ? `Search (${searchShortcut})` : undefined}
              data-tour="tour-search"
              onClick={() => {
                if (sidebarCollapsed) {
                  setSidebarCollapsed(false);
                  setTimeout(() => searchInputRef.current?.focus(), 60);
                }
              }}
            >
              <Search />
              <input
                ref={searchInputRef}
                type="text"
                placeholder="Search"
                aria-label="Search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onFocus={() => setSearchFocused(true)}
                onBlur={() => setTimeout(() => setSearchFocused(false), 150)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setSearchQuery("");
                    searchInputRef.current?.blur();
                  }
                  if (e.key === "Enter" && searchResults.length > 0) {
                    router.push(searchResults[0].href);
                    setSearchQuery("");
                    setSidebarOpen(false);
                    searchInputRef.current?.blur();
                  }
                }}
              />
              {searchQuery ? (
                <button
                  type="button"
                  className="sidebar-search-clear"
                  onMouseDown={(e) => { e.preventDefault(); setSearchQuery(""); }}
                  aria-label="Clear search"
                >
                  <X size={12} strokeWidth={2} />
                </button>
              ) : (
                <span className="kbd">{searchShortcut}</span>
              )}
            </label>

            {searchFocused && searchResults.length > 0 && (
              <div className="sidebar-search-dropdown" role="listbox">
                {searchResults.map((item) => {
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.href}
                      type="button"
                      role="option"
                      className="sidebar-search-result"
                      onMouseDown={() => {
                        router.push(item.href);
                        setSearchQuery("");
                        setSidebarOpen(false);
                      }}
                    >
                      <Icon size={14} strokeWidth={1.7} />
                      {item.label}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="nav-group-label">Persona</div>
          <nav className="nav-group" aria-label="Persona">
            {PERSONA_NAV.map(renderItem)}
          </nav>

          <div className="nav-group-label">You</div>
          <nav className="nav-group" aria-label="You">
            {YOU_NAV.map(renderItem)}
          </nav>

        </div>

        <div className="sidebar-footer">
          {renderItem(SETTINGS_NAV)}
          <div className="user-card" data-tour="tour-user-card">
            <Link
              href="/dashboard/settings/you"
              className="user-card-face"
              title="Edit your profile"
              aria-label="Edit your profile"
            >
              <Avatar size="sm" src={avatarUrl} name={displayName} />
            </Link>
            <div className="info">
              <Link href="/dashboard/settings/you" className="name" title={user?.email ?? undefined}>
                {displayName}
              </Link>
              {/* Nothing is shown until the standing is known, so the line never flips from one claim to the other. */}
              {ownerVerified !== null && (
                <Link
                  href="/dashboard/settings/identity"
                  className={`standing ${ownerVerified ? "is-verified" : ""}`}
                >
                  {ownerVerified ? <BadgeCheck size={12} /> : <ShieldAlert size={12} />}
                  {ownerVerified ? "Verified by Concordium" : "Not verified yet"}
                </Link>
              )}
            </div>
            <div className="user-card-actions">
              {user?.id && (
                <Link
                  href={`/p/${user.id}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="Open my public agent card"
                  aria-label="Open my public agent card"
                >
                  <Share2 size={14} />
                </Link>
              )}
              <button type="button" onClick={handleLogout} title="Sign out" aria-label="Sign out">
                <LogOut size={14} />
              </button>
            </div>
          </div>
        </div>
      </aside>

      <main className="app-main">
        <AppTopBar />
        {children}
      </main>

      {onToday && <TodayPanel />}

      <TaskToasts />
      <GuidedTour
        sidebarCollapsed={sidebarCollapsed}
        onExpandSidebar={() => setSidebarCollapsed(false)}
      />
    </div>
  );
}

export default function DashboardClientLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <DashboardProvider>
      <DashboardActivityProvider>
        <ChatProvider>
          <DashboardShell>{children}</DashboardShell>
        </ChatProvider>
      </DashboardActivityProvider>
    </DashboardProvider>
  );
}
