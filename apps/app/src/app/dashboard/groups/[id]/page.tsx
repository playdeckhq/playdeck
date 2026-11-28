"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import {
  Archive,
  ArrowLeft,
  Settings as SettingsIcon,
  ArrowUp,
  Users,
  Lock,
  Globe2,
  MoreHorizontal,
  Copy,
  Check,
  ChevronDown,
  ExternalLink,
  NotebookText,
  Calendar,
  CalendarDays,
  CalendarPlus,
  RefreshCw,
  Sparkle,
  X,
  Sparkles,
  Share2,
  ListChecks,
} from "lucide-react";
import { DotGrid, PageWait, WaitLine } from "@/components/ui/DotGrid";
import type { LucideIcon } from "lucide-react";
import { Avatar } from "@/components/ui";
import { defaultGroupStyle, generateAvatarDataUri } from "@/lib/dicebear";
import { useDashboard } from "@/contexts/DashboardContext";
import ApprovalsIndicator from "@/components/ApprovalsIndicator";
import { InvitePeoplePanel } from "@/components/groups/InvitePeoplePanel";
import { apiDelete, apiGet, apiPatch, apiPost, invalidate } from "@/lib/api";
import { getSupabase } from "@/lib/supabase";
import ServicesPanel from "@/components/chat/ServicesPanel";
import type { ServicesPanelPayload } from "@/components/chat/types";
import {
  parseSlashCommand,
  runAgentSearch,
  runServiceSearch,
  runServiceCard,
  suggestSlashCommands,
  type SlashCommandDef,
  HELP_TEXT,
} from "@/lib/services-commands";

interface Group {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  avatar_url: string | null;
  visibility: "private" | "open";
  owner_user_id: string;
  archived_at: string | null;
  invite_token: string | null;
}

interface Member {
  user_id: string;
  agent_id: string | null;
  role: "owner" | "admin" | "member";
  permissions: Record<string, boolean>;
  joined_at: string;
  display_name: string;
  avatar_url: string | null;
}

interface Message {
  id: string;
  group_id: string;
  sender_user_id: string | null;
  sender_agent_id: string | null;
  sender_name: string | null;
  channel: "human" | "agent" | "system" | "broadcast";
  content: string;
  reply_to: string | null;
  created_at: string;
  /** Local-only payload for slash-command results (e.g. /services). These
   *  rows live in client state only — they are not POSTed to the server
   *  and not broadcast to other members. Marked with id `local-svc-…`. */
  services?: ServicesPanelPayload;
}

type PanelId = "people" | "brief" | "schedule" | "memory" | "tasks";

const PANEL_TABS: Array<{ id: PanelId; label: string; icon: LucideIcon }> = [
  { id: "people", label: "Members", icon: Users },
  { id: "brief", label: "Brief", icon: NotebookText },
  { id: "schedule", label: "Schedule", icon: CalendarDays },
  { id: "memory", label: "Memory", icon: Sparkle },
  { id: "tasks", label: "To-dos", icon: ListChecks },
];

const ROLE_LABEL: Record<Member["role"], string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
};

export default function GroupChatPage() {
  const params = useParams<{ id: string }>();
  const groupId = params?.id;
  const { user } = useDashboard();
  const router = useRouter();

  const [group, setGroup] = useState<Group | null>(null);
  const [memberCount, setMemberCount] = useState(0);
  const [members, setMembers] = useState<Member[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  const [loading, setLoading] = useState(true);
  const [messagesLoading, setMessagesLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [openPanel, setOpenPanel] = useState<PanelId | null>(null);

  const togglePanel = (tab: PanelId) => {
    setOpenPanel((prev) => (prev === tab ? null : tab));
  };

  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const resizeComposerInput = useCallback((el: HTMLTextAreaElement | null = inputRef.current) => {
    if (!el) return;
    const maxHeight =
      typeof window !== "undefined" && window.matchMedia("(max-width: 640px)").matches
        ? 112
        : 160;
    el.style.height = "auto";
    const nextHeight = Math.min(el.scrollHeight, maxHeight);
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = el.scrollHeight > maxHeight ? "auto" : "hidden";
  }, []);

  // ── @-mention autocomplete state ──────────────────────────────────
  // mentionQuery is the text after the trigger `@`, or null when no
  // mention is in flight. mentionStart is the index of the `@` in the
  // textarea so we know what to replace when the user picks one.
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionStart, setMentionStart] = useState<number>(0);
  const [mentionIndex, setMentionIndex] = useState(0);

  // ── "/todo" picker state — declared ahead of the slash-command block
  // below since it needs to know todoPickerOpen to decide whether the
  // generic "/" popover should still render. See the full comment further
  // down, next to the effects that drive this picker.
  const [todoPickerOpen, setTodoPickerOpen] = useState(false);
  const [todoSuggestions, setTodoSuggestions] = useState<
    { id: string; title: string; done: boolean }[]
  >([]);
  const [todoPickerLoading, setTodoPickerLoading] = useState(false);
  const [todoIndex, setTodoIndex] = useState(0);
  const [selectedTodoIds, setSelectedTodoIds] = useState<Set<string>>(new Set());
  const [todoInsert, setTodoInsert] = useState<{ prefix: string; suffix: string } | null>(null);

  const detectTodoTrigger = useCallback((text: string, caret: number) => {
    let i = caret - 1;
    while (i >= 0 && !/\s/.test(text[i])) i -= 1;
    const tokenStart = i + 1;
    if (text.slice(tokenStart, caret) !== "/todo") return null;
    return { prefix: text.slice(0, tokenStart), suffix: text.slice(caret) };
  }, []);

  // ── Slash-command autocomplete state ──────────────────────────────
  // Slash suggestions only fire when the draft starts with `/` and no
  // space has been typed yet. Mutually exclusive with the @-mention
  // picker (which never triggers at position 0 with `/`).
  const slashSuggestions: SlashCommandDef[] = suggestSlashCommands(draft) || [];
  // Once the todo picker takes over (see below), it owns the popover UI.
  const slashOpen = slashSuggestions.length > 0 && !todoPickerOpen;
  const [slashIndex, setSlashIndex] = useState(0);
  useEffect(() => {
    if (slashIndex >= slashSuggestions.length) setSlashIndex(0);
  }, [slashSuggestions.length, slashIndex]);
  const pickSlashCommand = useCallback(
    (cmd: SlashCommandDef) => {
      if (cmd.name === "todo") {
        setTodoInsert({ prefix: "", suffix: "" });
        setTodoPickerOpen(true);
        setSelectedTodoIds(new Set());
        setDraft("");
        return;
      }
      setDraft(cmd.insertText);
      requestAnimationFrame(() => {
        const el = inputRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(cmd.insertText.length, cmd.insertText.length);
        resizeComposerInput(el);
      });
    },
    [resizeComposerInput],
  );

  // ── "/todo" picker — lists MY OWN open todos with a checkbox per row so
  // I can select several at once. Typing "/todo" ANYWHERE in the draft
  // (not just as the whole message) triggers it — detectTodoTrigger above
  // walks back from the caret to the start of the current whitespace-
  // delimited token and checks it's exactly "/todo". `todoInsert`
  // remembers what came before/after that token so the picker can splice
  // the picked-items summary back into the same spot instead of
  // clobbering the rest of the message. Every toggle re-renders the draft
  // as "1. first title, 3. third title …" (numbered by list position).
  // Purely a compose-time text insertion; nothing is created/mutated
  // until the message sends and goes through the normal @mention dispatch.
  useEffect(() => {
    if (!todoPickerOpen) return;
    let cancelled = false;
    setTodoPickerLoading(true);
    apiGet<{ todos: { id: string; title: string; done: boolean }[] }>("/api/todos/", {
      noCache: true,
    })
      .then((data) => {
        if (!cancelled) setTodoSuggestions(data.todos.filter((t) => !t.done));
      })
      .catch((err) => {
        console.error("Loading to-dos for the picker failed", err);
        if (!cancelled) setTodoSuggestions([]);
      })
      .finally(() => {
        if (!cancelled) setTodoPickerLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [todoPickerOpen]);

  useEffect(() => {
    if (todoIndex >= todoSuggestions.length) setTodoIndex(0);
  }, [todoSuggestions.length, todoIndex]);

  // While the picker is open, the "/todo" spot IS the checked-items
  // summary — kept in sync live as boxes are (un)checked, with the rest of
  // the message (todoInsert.prefix/suffix) left untouched. Once closed
  // (Enter/Tab/Escape) this stops running, so the user is free to edit.
  useEffect(() => {
    if (!todoPickerOpen || !todoInsert) return;
    const parts = todoSuggestions
      .map((t, i) => ({ t, num: i + 1 }))
      .filter(({ t }) => selectedTodoIds.has(t.id))
      .map(({ t, num }) => `${num}. ${t.title}`);
    const summary = parts.length ? parts.join(", ") + " " : "";
    setDraft(todoInsert.prefix + summary + todoInsert.suffix);
    const caretPos = todoInsert.prefix.length + summary.length;
    requestAnimationFrame(() => {
      inputRef.current?.setSelectionRange(caretPos, caretPos);
      resizeComposerInput();
    });
  }, [selectedTodoIds, todoSuggestions, todoPickerOpen, todoInsert, resizeComposerInput]);

  const toggleTodoSelection = useCallback((id: string) => {
    setSelectedTodoIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const closeTodoPicker = useCallback(
    (cancel: boolean) => {
      setTodoPickerOpen(false);
      if (cancel && todoInsert) {
        setSelectedTodoIds(new Set());
        setDraft(todoInsert.prefix + todoInsert.suffix);
      }
      setTodoInsert(null);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        resizeComposerInput();
      });
    },
    [resizeComposerInput, todoInsert],
  );

  // ── "X's persona is replying…" indicator ──────────────────────────
  // After a successful POST, the backend returns mentioned_user_ids. We
  // park each one here with an expiry so the realtime arrival of the
  // persona's `channel='agent'` row (or a 60s timeout) clears it.
  const [pendingReplies, setPendingReplies] = useState<
    Array<{ userId: string; expiresAt: number }>
  >([]);

  const myMembership = useMemo(
    () => members.find((m) => m.user_id === user?.id) ?? null,
    [members, user?.id],
  );
  const canPost = (myMembership?.permissions?.can_post ?? true) !== false;
  const isManager = myMembership?.role === "owner" || myMembership?.role === "admin";
  const isOwner = myMembership?.role === "owner";

  // ── Mention helpers ─────────────────────────────────────────────
  // Filtered roster suggestions for the current `@…` query, ranked by:
  // exact-prefix match first, then case-insensitive substring match.
  // Self is excluded so a user can't @ themselves into a reply loop.
  const mentionSuggestions = useMemo(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.trim().toLowerCase();
    const pool = members.filter((m) => m.user_id !== user?.id && m.agent_id);
    if (!q) return pool.slice(0, 6);
    const prefix = pool.filter((m) => (m.display_name || "").toLowerCase().startsWith(q));
    const rest = pool.filter(
      (m) =>
        !(m.display_name || "").toLowerCase().startsWith(q) &&
        (m.display_name || "").toLowerCase().includes(q),
    );
    return [...prefix, ...rest].slice(0, 6);
  }, [members, mentionQuery, user?.id]);

  // Detect whether the cursor is currently sitting in an @-mention
  // and surface the query slice for the autocomplete dropdown.
  const handleDraftChange = useCallback((value: string) => {
    setDraft(value);
    const el = inputRef.current;
    if (!el) {
      setMentionQuery(null);
      return;
    }
    const caret = el.selectionStart ?? value.length;
    if (!todoPickerOpen) {
      const trigger = detectTodoTrigger(value, caret);
      if (trigger) {
        setTodoInsert(trigger);
        setTodoPickerOpen(true);
        setSelectedTodoIds(new Set());
        setDraft(trigger.prefix + trigger.suffix);
        setMentionQuery(null);
        return;
      }
    }
    // Walk back from the caret looking for an `@` un-broken by whitespace.
    // If we find a whitespace before an `@`, no mention is active.
    let i = caret - 1;
    while (i >= 0) {
      const ch = value[i];
      if (ch === "@") break;
      if (ch === " " || ch === "\n" || ch === "\t") {
        setMentionQuery(null);
        return;
      }
      i -= 1;
    }
    if (i < 0) {
      setMentionQuery(null);
      return;
    }
    // `@` must be at start of string or preceded by whitespace — otherwise
    // it's part of an email address.
    if (i > 0) {
      const before = value[i - 1];
      if (before !== " " && before !== "\n" && before !== "\t") {
        setMentionQuery(null);
        return;
      }
    }
    const query = value.slice(i + 1, caret);
    setMentionStart(i);
    setMentionQuery(query);
    setMentionIndex(0);
  }, [todoPickerOpen, detectTodoTrigger]);

  const insertMention = useCallback(
    (member: Member) => {
      const el = inputRef.current;
      if (!el || mentionQuery === null) return;
      const caret = el.selectionStart ?? draft.length;
      const before = draft.slice(0, mentionStart);
      const after = draft.slice(caret);
      const name = member.display_name || "Replica";
      const next = `${before}@${name} ${after}`;
      setDraft(next);
      setMentionQuery(null);
      // Restore the caret right after the inserted mention.
      requestAnimationFrame(() => {
        const pos = before.length + name.length + 2;
        el.focus();
        el.setSelectionRange(pos, pos);
        resizeComposerInput(el);
      });
    },
    [draft, mentionQuery, mentionStart, resizeComposerInput],
  );

  useEffect(() => {
    resizeComposerInput();
  }, [draft, resizeComposerInput]);

  const markGroupRead = useCallback(async () => {
    if (!groupId) return;
    try {
      await apiPost(`/api/groups/${groupId}/read`, {});
      // The groups list is cached; clear it so the unread badge disappears
      // the next time the user navigates back.
      invalidate("/api/groups/");
    } catch (err) {
      // Nothing to show the person: the unread count is put right the next time the team opens.
      console.error("Marking the team as read failed", err);
    }
  }, [groupId]);

  useEffect(() => {
    if (!groupId) return;
    let cancelled = false;
    setLoading(true);
    setMessagesLoading(true);
    setGroup(null);
    setMembers([]);
    setMessages([]);
    setHasMoreMessages(false);
    setError(null);
    setNotFound(false);
    (async () => {
      try {
        // The room shell should not wait for its roster and transcript. Get
        // metadata first so the header/composer can paint immediately, then
        // hydrate the two secondary panels in parallel.
        const g = await apiGet<{ group: Group; member_count: number }>(`/api/groups/${groupId}`);
        if (cancelled) return;
        setGroup(g.group);
        setMemberCount(g.member_count);
        setNotFound(false);
        setLoading(false);
        void markGroupRead();

        const [ms, msgs] = await Promise.all([
          apiGet<{ members: Member[] }>(`/api/groups/${groupId}/members`).catch((err) => {
            console.error("Loading the team's members failed", err);
            return { members: [] as Member[] };
          }),
          apiGet<{ messages: Message[]; has_more?: boolean }>(`/api/groups/${groupId}/messages?limit=50`),
        ]);
        if (cancelled) return;
        setMembers(ms.members);
        setMessages(msgs.messages);
        setHasMoreMessages(msgs.has_more === true);
      } catch (e) {
        if (cancelled) return;
        const msg = e instanceof Error ? e.message : "";
        if (msg.toLowerCase().includes("not found")) {
          setNotFound(true);
        } else {
          console.error("Loading the team failed", e);
          setError("The team did not load. Reload the page to try again.");
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
          setMessagesLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [groupId, markGroupRead]);

  const loadOlderMessages = useCallback(async () => {
    if (!groupId || !hasMoreMessages || loadingOlderMessages || messages.length === 0) return;
    setLoadingOlderMessages(true);
    try {
      const before = encodeURIComponent(messages[0].created_at);
      const data = await apiGet<{ messages: Message[]; has_more?: boolean }>(
        `/api/groups/${groupId}/messages?limit=50&before=${before}`,
        { noCache: true },
      );
      setMessages((prev) => {
        const byId = new Map<string, Message>();
        for (const message of [...(data.messages || []), ...prev]) byId.set(message.id, message);
        return Array.from(byId.values()).sort(
          (a, b) => Date.parse(a.created_at) - Date.parse(b.created_at),
        );
      });
      setHasMoreMessages(data.has_more === true);
    } catch (e) {
      console.error("Loading earlier messages failed", e);
      setError("Earlier messages did not load. Try again.");
    } finally {
      setLoadingOlderMessages(false);
    }
  }, [groupId, hasMoreMessages, loadingOlderMessages, messages]);

  // Realtime — new inserts on persona_group_messages scoped to this group.
  // The RLS policy (member-only SELECT) prevents non-members from
  // subscribing successfully, so this also defends against a token-only
  // attacker spoofing membership client-side.
  useEffect(() => {
    if (!groupId || notFound) return;
    const sb = getSupabase();
    const channel = sb
      .channel(`group-${groupId}`)
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "persona_group_messages",
          filter: `group_id=eq.${groupId}`,
        },
        (payload) => {
          const msg = payload.new as Message;
          setMessages((prev) => {
            // Already have this real row (from the POST response).
            if (prev.find((m) => m.id === msg.id)) return prev;
            // Match an optimistic message we appended locally on send.
            // Same sender, same content, within a 30s window — that's
            // a strong enough signal without needing a server-issued
            // dedup token.
            const optimistic = prev.find(
              (m) =>
                m.id.startsWith("local-") &&
                m.sender_user_id === msg.sender_user_id &&
                m.content === msg.content &&
                Math.abs(Date.parse(m.created_at) - Date.parse(msg.created_at)) < 30_000,
            );
            if (optimistic) {
              return prev.map((m) => (m.id === optimistic.id ? msg : m));
            }
            return [...prev, msg];
          });
          // An agent-channel arrival clears the pending indicator for
          // that persona's principal. We match on sender_user_id because
          // that's what the dispatch tracks; the orchestrator writes
          // both ids on agent rows.
          if (msg.channel === "agent" && msg.sender_user_id) {
            setPendingReplies((prev) =>
              prev.filter((p) => p.userId !== msg.sender_user_id),
            );
          }
          if (msg.sender_user_id !== user?.id) {
            void markGroupRead();
          }
        },
      )
      .subscribe();
    return () => {
      sb.removeChannel(channel);
    };
  }, [groupId, notFound, markGroupRead, user?.id]);

  // Sweep expired pending-reply markers once a second. A persona that
  // never answers (LLM error, no deployed agent on that account, etc.)
  // shouldn't leave a permanent "is replying…" ghost.
  useEffect(() => {
    if (!pendingReplies.length) return;
    const id = window.setInterval(() => {
      const now = Date.now();
      setPendingReplies((prev) => prev.filter((p) => p.expiresAt > now));
    }, 1000);
    return () => window.clearInterval(id);
  }, [pendingReplies.length]);

  // Auto-scroll to bottom whenever the message list grows. Smooth scroll
  // for new content, instant on first paint so users don't see the
  // scroll-zoom animation when they first open the room.
  const firstScrollRef = useRef(true);
  useEffect(() => {
    if (!messages.length) return;
    scrollRef.current?.scrollIntoView({
      behavior: firstScrollRef.current ? "auto" : "smooth",
    });
    firstScrollRef.current = false;
  }, [messages.length]);

  // Slash-command results in groups are LOCAL-ONLY — they render in the
  // user's view but are never posted to /api/groups/{id}/messages or
  // broadcast to other members. The `local-svc-` id prefix keeps them
  // from colliding with optimistic message ids or realtime arrivals.
  const appendLocalServiceMsg = useCallback(
    (services: ServicesPanelPayload): string => {
      if (!groupId || !user) return "";
      const id = `local-svc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const row: Message = {
        id,
        group_id: groupId,
        sender_user_id: user.id,
        sender_agent_id: null,
        sender_name: null,
        channel: "system",
        content: "",
        reply_to: null,
        created_at: new Date().toISOString(),
        services,
      };
      setMessages((prev) => [...prev, row]);
      return id;
    },
    [groupId, user],
  );

  const updateLocalServiceMsg = useCallback(
    (id: string, services: ServicesPanelPayload) => {
      setMessages((prev) =>
        prev.map((m) => (m.id === id ? { ...m, services } : m)),
      );
    },
    [],
  );

  const handleCardLookup = useCallback(
    async (entityId: string) => {
      const id = appendLocalServiceMsg({
        kind: "card",
        entityId,
        loading: true,
      });
      try {
        const card = await runServiceCard(entityId);
        updateLocalServiceMsg(id, { kind: "card", entityId, card });
      } catch (e) {
        console.error("Loading a card failed", e);
        updateLocalServiceMsg(id, {
          kind: "error",
          error: "That card did not load. Try again.",
        });
      }
    },
    [appendLocalServiceMsg, updateLocalServiceMsg],
  );

  const tryHandleSlashCommand = useCallback(
    async (content: string): Promise<boolean> => {
      const cmd = parseSlashCommand(content);
      if (!cmd) return false;

      // The user's command itself is echoed as a local "human" message so
      // they can see what they typed — but we set sender_name to "you (private)"
      // to make clear it's not broadcast. Skipping the echo entirely also works;
      // we keep it for now so the thread reads naturally.
      if (cmd.kind === "help") {
        appendLocalServiceMsg({ kind: "help", helpText: HELP_TEXT });
        setDraft("");
        return true;
      }
      if (cmd.kind === "invalid") {
        appendLocalServiceMsg({ kind: "error", error: cmd.hint });
        setDraft("");
        return true;
      }
      if (cmd.kind === "agents") {
        const id = appendLocalServiceMsg({
          kind: "agents",
          query: cmd.query,
          loading: true,
        });
        setDraft("");
        try {
          const agents = await runAgentSearch(cmd.query);
          updateLocalServiceMsg(id, { kind: "agents", query: cmd.query, agents });
        } catch (e) {
          console.error("A search from the message box failed", e);
          updateLocalServiceMsg(id, {
            kind: "error",
            error: "The search did not work. Try again.",
          });
        }
        return true;
      }
      if (cmd.kind === "services") {
        const id = appendLocalServiceMsg({
          kind: "search",
          query: cmd.query,
          loading: true,
        });
        setDraft("");
        try {
          const search = await runServiceSearch(cmd.query);
          updateLocalServiceMsg(id, { kind: "search", query: cmd.query, search });
        } catch (e) {
          console.error("A search from the message box failed", e);
          updateLocalServiceMsg(id, {
            kind: "error",
            error: "The search did not work. Try again.",
          });
        }
        return true;
      }
      if (cmd.kind === "card") {
        const id = appendLocalServiceMsg({
          kind: "card",
          entityId: cmd.entityId,
          loading: true,
        });
        setDraft("");
        try {
          const card = await runServiceCard(cmd.entityId);
          updateLocalServiceMsg(id, {
            kind: "card",
            entityId: cmd.entityId,
            card,
          });
        } catch (e) {
          console.error("Loading a card failed", e);
          updateLocalServiceMsg(id, {
            kind: "error",
            error: "That card did not load. Try again.",
          });
        }
        return true;
      }
      return false;
    },
    [appendLocalServiceMsg, updateLocalServiceMsg],
  );

  const handleSend = useCallback(async () => {
    if (!groupId || !user) return;
    const originalContent = draft.trim();
    if (!originalContent) return;
    setError(null);

    // Slash commands run locally; never POSTed to the group.
    if (await tryHandleSlashCommand(originalContent)) return;

    // Wrap every picked-from-/todo title still present in the text so it
    // renders as a highlighted chip (and is recognized server-side as an
    // unambiguous task title) — only for titles the user hasn't since
    // edited away.
    const pickedTitles = todoSuggestions
      .filter((s) => selectedTodoIds.has(s.id))
      .map((s) => s.title);
    let content = originalContent;
    for (const title of pickedTitles) {
      if (content.includes(title)) content = content.replace(title, `{{todo::${title}}}`);
    }
    setSelectedTodoIds(new Set());

    // Optimistic append — render the message instantly so the chat
    // feels snappy. We tag the id with `local-` so the realtime
    // handler and the POST response both know how to swap it for the
    // real DB row, and so we can roll it back on failure.
    const tempId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const displayName =
      (user.user_metadata?.full_name as string | undefined) ||
      (user.user_metadata?.name as string | undefined) ||
      (user.email?.split("@")[0] as string | undefined) ||
      "You";
    const optimistic: Message = {
      id: tempId,
      group_id: groupId,
      sender_user_id: user.id,
      sender_agent_id: myMembership?.agent_id ?? null,
      sender_name: displayName,
      channel: "human",
      content,
      reply_to: null,
      created_at: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimistic]);
    setDraft("");
    setMentionQuery(null);
    inputRef.current?.focus();
    setSending(true);

    try {
      const r = await apiPost<{
        message: Message | null;
        mentioned_user_ids?: string[];
      }>(`/api/groups/${groupId}/messages`, {
        content,
        time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      // Swap the optimistic row for the server-confirmed one. If
      // realtime already delivered the real row first (unusual but
      // possible), the realtime handler will have done the swap and
      // this becomes a no-op.
      setMessages((prev) => {
        const real = r.message;
        if (!real) return prev.filter((m) => m.id !== tempId);
        if (prev.some((m) => m.id === real.id)) {
          return prev.filter((m) => m.id !== tempId);
        }
        return prev.map((m) => (m.id === tempId ? real : m));
      });
      const fired = r.mentioned_user_ids || [];
      if (fired.length) {
        const expiresAt = Date.now() + 60_000;
        setPendingReplies((prev) => {
          const next = prev.filter((p) => !fired.includes(p.userId));
          return [...next, ...fired.map((uid) => ({ userId: uid, expiresAt }))];
        });
      }
    } catch (e) {
      // Rollback — drop the optimistic message and restore the draft so
      // the user can fix and retry without retyping.
      setMessages((prev) => prev.filter((m) => m.id !== tempId));
      setDraft(originalContent);
      console.error("Sending a team message failed", e);
      setError("Your message was not sent. Try again.");
    } finally {
      setSending(false);
    }
  }, [groupId, draft, user, myMembership, tryHandleSlashCommand, todoSuggestions, selectedTodoIds]);

  if (notFound) {
    return (
      <div className="team-room">
        <div className="team-lost">
          <b>This team is not here</b>
          <p>It may have been archived, or you are not a member of it.</p>
          <Link href="/dashboard/groups" className="pd-btn">
            <ArrowLeft size={14} aria-hidden="true" />
            Back to teams
          </Link>
        </div>
      </div>
    );
  }

  if (loading || !group) {
    return (
      <div className="team-room">
        {error ? (
          <p className="team-loading" role="alert">
            {error}
          </p>
        ) : (
          <PageWait label="Loading the team" />
        )}
      </div>
    );
  }

  return (
    <div className="team-room">
      <header className="team-head">
        <Link href="/dashboard/groups" className="team-icon-btn" aria-label="Back to teams">
          <ArrowLeft size={16} aria-hidden="true" />
        </Link>
        <span className="team-avatar" aria-hidden="true">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={group.avatar_url || generateAvatarDataUri(defaultGroupStyle(), group.slug)}
            alt=""
          />
        </span>
        <div className="team-head-name">
          <h1 className="pd-h">{group.name}</h1>
          <p>
            {group.visibility === "private" ? (
              <Lock size={12} aria-hidden="true" />
            ) : (
              <Globe2 size={12} aria-hidden="true" />
            )}
            <span>{group.visibility === "private" ? "Private" : "Open"}</span>
            <Users size={12} aria-hidden="true" />
            <span>{memberCount} member{memberCount === 1 ? "" : "s"}</span>
          </p>
        </div>
        <div className="pd-seg team-head-tabs" role="tablist" aria-label="Team panels">
          {PANEL_TABS.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              role="tab"
              className={openPanel === id ? "is-on" : undefined}
              aria-selected={openPanel === id}
              aria-label={label}
              title={label}
              onClick={() => togglePanel(id)}
            >
              <Icon size={14} aria-hidden="true" />
              <span>{label}</span>
            </button>
          ))}
        </div>
        {isManager && (
          <Link
            href={`/dashboard/groups/${groupId}/settings`}
            className="team-icon-btn team-head-settings"
            aria-label="Team settings"
            title="Team settings"
          >
            <SettingsIcon size={16} aria-hidden="true" />
          </Link>
        )}
        <div className="team-head-me">
          <ApprovalsIndicator />
          <GroupShareButton userId={user?.id} />
          <span className="team-head-face" role="img" aria-label={user?.user_metadata?.full_name || "You"}>
            <Avatar
              size="sm"
              src={user?.user_metadata?.avatar_url || user?.user_metadata?.picture || null}
              name={user?.user_metadata?.full_name || user?.user_metadata?.name || user?.email?.split("@")[0] || "You"}
            />
          </span>
        </div>
        <HeaderMenu
          group={group}
          groupId={groupId || ""}
          isOwner={isOwner}
          isManager={isManager}
          onArchived={() => router.push("/dashboard/groups")}
        />
      </header>

      <div className="team-body">
        <main className="team-main">
          <div className="team-scroll">
            {messagesLoading ? (
              <PageWait label="Loading messages" />
            ) : messages.length === 0 ? (
              <div className="team-quiet">
                <b>No messages yet</b>
                <p>
                  Say hello. When others join, mention someone with @ to ask their replica a question.
                </p>
              </div>
            ) : (
              <ul className="team-msgs">
                {hasMoreMessages && (
                  <li className="team-more">
                    <button
                      type="button"
                      className="pd-btn"
                      onClick={() => void loadOlderMessages()}
                      disabled={loadingOlderMessages}
                    >
                      {loadingOlderMessages ? "Loading earlier messages…" : "Show earlier messages"}
                    </button>
                  </li>
                )}
                {messages.map((m, i) => {
                  // A result of a command typed in the message box. Only this person sees it,
                  // so it is a panel in the list and not a message from anyone.
                  if (m.services) {
                    return (
                      <li key={m.id} className="team-msg-tool">
                        <ServicesPanel
                          payload={m.services}
                          onCardLookup={handleCardLookup}
                        />
                      </li>
                    );
                  }
                  const isMine = m.sender_user_id === user?.id;
                  const prev = i > 0 ? messages[i - 1] : null;
                  // Only show the sender label on the first message of a
                  // new run by that sender (or after a 5-min gap). Mirrors
                  // the home chat where the avatar+name only appear once
                  // at the top of a turn.
                  const showSender =
                    !isMine && (
                      !prev ||
                      prev.sender_user_id !== m.sender_user_id ||
                      prev.sender_agent_id !== m.sender_agent_id ||
                      prev.channel !== m.channel ||
                      Date.parse(m.created_at) - Date.parse(prev.created_at) > 5 * 60 * 1000
                    );
                  const sender = members.find((mm) => mm.user_id === m.sender_user_id);
                  const senderName = m.sender_name || sender?.display_name || (m.channel === "agent" ? "Replica" : "Someone");
                  const myAvatar =
                    (user?.user_metadata?.avatar_url as string | undefined) ||
                    (user?.user_metadata?.picture as string | undefined);
                  const myName =
                    (user?.user_metadata?.full_name as string | undefined) ||
                    (user?.user_metadata?.name as string | undefined) ||
                    (user?.email?.split("@")[0] as string | undefined) ||
                    "You";
                  return (
                    <li
                      key={m.id}
                      className={`team-msg team-msg--${m.channel}${isMine ? " is-mine" : ""}`}
                    >
                      {!isMine && (
                        <span className="team-msg-face" aria-hidden="true">
                          <Avatar
                            size="sm"
                            name={senderName}
                            src={sender?.avatar_url || undefined}
                            variant="accent"
                          />
                        </span>
                      )}
                      <div className="team-msg-body">
                        {(showSender || m.channel === "agent") && (
                          <div className="team-msg-who">
                            {senderName}
                            {m.channel === "agent" && (
                              <span className="pd-pill team-pill" title={`Replica speaking for ${senderName}`}>
                                <Sparkles size={11} aria-hidden="true" />
                                Replica
                              </span>
                            )}
                          </div>
                        )}
                        <div className="team-bubble">
                          {renderWithMentions(m.content, members, user?.id)}
                        </div>
                      </div>
                      {isMine && (
                        <span className="team-msg-face" aria-hidden="true">
                          <Avatar size="sm" name={myName} src={myAvatar} />
                        </span>
                      )}
                    </li>
                  );
                })}
                <div ref={scrollRef} />
              </ul>
            )}
          </div>

          <PendingRepliesBar pending={pendingReplies} members={members} />

          <div className="team-composer">
            {!canPost && <p className="team-note">You cannot post in this team.</p>}
            {error && (
              <p className="team-alert" role="alert">
                {error}
              </p>
            )}
            {mentionQuery !== null && mentionSuggestions.length > 0 && (
              <ul className="team-pick" role="listbox" aria-label="Mention a member">
                {mentionSuggestions.map((s, idx) => (
                  <li
                    key={s.user_id}
                    role="option"
                    aria-selected={idx === mentionIndex}
                    className={idx === mentionIndex ? "team-pick-row is-on" : "team-pick-row"}
                    onMouseEnter={() => setMentionIndex(idx)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      insertMention(s);
                    }}
                  >
                    <Avatar size="xs" name={s.display_name} src={s.avatar_url || undefined} variant="accent" />
                    <b>{s.display_name}</b>
                    <small>{ROLE_LABEL[s.role]}</small>
                  </li>
                ))}
              </ul>
            )}
            {slashOpen && (
              <ul className="team-pick" role="listbox" aria-label="Commands">
                {slashSuggestions.map((cmd, i) => (
                  <li
                    key={cmd.name}
                    role="option"
                    aria-selected={i === slashIndex}
                    className={i === slashIndex ? "team-pick-row is-on" : "team-pick-row"}
                    onMouseEnter={() => setSlashIndex(i)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      pickSlashCommand(cmd);
                    }}
                  >
                    <b>/{cmd.name}</b>
                    {cmd.args && <i>{cmd.args}</i>}
                    <small>{cmd.description}</small>
                  </li>
                ))}
              </ul>
            )}
            {todoPickerOpen && (
              <div className="team-pick-wrap">
                <button
                  type="button"
                  className="team-icon-btn team-icon-btn--sm team-pick-close"
                  aria-label="Close the to-do list"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => closeTodoPicker(false)}
                >
                  <X size={13} aria-hidden="true" />
                </button>
                <ul className="team-pick" role="listbox" aria-label="Your to-dos" aria-multiselectable="true">
                  {todoPickerLoading ? (
                    <li className="team-pick-row is-note" role="presentation">
                      <small className="wait-line"><DotGrid />Loading your to-dos</small>
                    </li>
                  ) : todoSuggestions.length === 0 ? (
                    <li className="team-pick-row is-note" role="presentation">
                      <small>No open to-dos. Add one under Needs you.</small>
                    </li>
                  ) : (
                    todoSuggestions.map((t, i) => (
                      <li
                        key={t.id}
                        role="option"
                        aria-selected={selectedTodoIds.has(t.id)}
                        className={i === todoIndex ? "team-pick-row is-on" : "team-pick-row"}
                        onMouseEnter={() => setTodoIndex(i)}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          toggleTodoSelection(t.id);
                        }}
                      >
                        <span
                          className={selectedTodoIds.has(t.id) ? "team-tick is-on" : "team-tick"}
                          aria-hidden="true"
                        >
                          {selectedTodoIds.has(t.id) && <Check size={11} strokeWidth={3} />}
                        </span>
                        <span className="team-pick-title">
                          {i + 1}. {t.title}
                        </span>
                      </li>
                    ))
                  )}
                </ul>
              </div>
            )}
            <div className="team-input-box">
              <textarea
                ref={inputRef}
                value={draft}
                onChange={(e) => {
                  handleDraftChange(e.target.value);
                  resizeComposerInput(e.currentTarget);
                }}
                onKeyDown={(e) => {
                  if (slashOpen) {
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      setSlashIndex((i) => (i + 1) % slashSuggestions.length);
                      return;
                    }
                    if (e.key === "ArrowUp") {
                      e.preventDefault();
                      setSlashIndex(
                        (i) =>
                          (i - 1 + slashSuggestions.length) % slashSuggestions.length,
                      );
                      return;
                    }
                    if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                      e.preventDefault();
                      pickSlashCommand(slashSuggestions[slashIndex]);
                      return;
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setDraft("");
                      return;
                    }
                  }
                  if (todoPickerOpen) {
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      if (todoSuggestions.length > 0) {
                        setTodoIndex((i) => (i + 1) % todoSuggestions.length);
                      }
                      return;
                    }
                    if (e.key === "ArrowUp") {
                      e.preventDefault();
                      if (todoSuggestions.length > 0) {
                        setTodoIndex(
                          (i) => (i - 1 + todoSuggestions.length) % todoSuggestions.length,
                        );
                      }
                      return;
                    }
                    if (e.key === "Tab") {
                      e.preventDefault();
                      if (todoSuggestions[todoIndex]) toggleTodoSelection(todoSuggestions[todoIndex].id);
                      return;
                    }
                    if (e.key === "Enter") {
                      e.preventDefault();
                      closeTodoPicker(false);
                      return;
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      closeTodoPicker(true);
                      return;
                    }
                  }
                  if (mentionQuery !== null && mentionSuggestions.length > 0) {
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      setMentionIndex((i) => (i + 1) % mentionSuggestions.length);
                      return;
                    }
                    if (e.key === "ArrowUp") {
                      e.preventDefault();
                      setMentionIndex(
                        (i) => (i - 1 + mentionSuggestions.length) % mentionSuggestions.length,
                      );
                      return;
                    }
                    if (e.key === "Enter" || e.key === "Tab") {
                      e.preventDefault();
                      insertMention(mentionSuggestions[mentionIndex]);
                      return;
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setMentionQuery(null);
                      return;
                    }
                  }
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
                onBlur={() => {
                  if (todoPickerOpen) closeTodoPicker(false);
                }}
                disabled={!canPost || sending}
                rows={1}
                placeholder={
                  canPost
                    ? "Message the team. Type @ to mention someone, / for commands"
                    : "You cannot post here"
                }
                aria-label="Message the team"
                maxLength={4000}
              />
              <button
                type="button"
                className="team-send"
                onClick={() => void handleSend()}
                disabled={!canPost || sending || !draft.trim()}
                aria-label="Send message"
              >
                <ArrowUp size={15} aria-hidden="true" />
              </button>
            </div>
          </div>
        </main>

        {openPanel !== null && (
          <button
            type="button"
            className="team-rail-veil"
            aria-label="Close this panel"
            onClick={() => setOpenPanel(null)}
          />
        )}

        <GroupRightRail
          groupId={groupId || ""}
          members={members}
          currentUserId={user?.id}
          isManager={isManager}
          isOwner={myMembership?.role === "owner"}
          open={openPanel !== null}
          tab={openPanel ?? "people"}
          onClose={() => setOpenPanel(null)}
        />
      </div>
    </div>
  );
}

// Server-side regex equivalent for highlighting. Same shape as
// backend/agent/group_dispatch.py _MENTION_RE so what the user sees as a
// highlighted mention is what the dispatcher will actually fire on.
const MENTION_RE = /@([A-Z][A-Za-z0-9_]{0,30}(?:\s+[A-Z][A-Za-z0-9_]{0,30})?)/g;

// A todo picked from the "/todo" composer picker is wrapped in this marker
// before send (see handleSend above) so it renders as a highlighted
// chip instead of raw text — same idea as @mentions above. Also recognized
// server-side by backend/agent/group_dispatch.py's extract_unambiguous_task,
// which treats it as an even stronger signal than a quoted phrase.
const TODO_MARKER_RE = /\{\{todo::([^}]+)\}\}/g;
// Combined token matcher used only for rendering — walks the content once,
// picking out whichever of the two token shapes appears at each position.
const RENDER_TOKEN_RE = new RegExp(
  `${MENTION_RE.source}|${TODO_MARKER_RE.source}`,
  "g",
);

function renderWithMentions(
  content: string,
  members: Member[],
  myUserId: string | undefined,
): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const lower = (s: string | null | undefined) => (s || "").toLowerCase();
  let cursor = 0;
  let key = 0;
  for (const match of content.matchAll(RENDER_TOKEN_RE)) {
    const idx = match.index ?? 0;
    if (idx > cursor) {
      nodes.push(<span key={key++}>{content.slice(cursor, idx)}</span>);
    }
    const mentionRaw = match[1];
    const todoTitle = match[2];
    if (todoTitle !== undefined) {
      nodes.push(
        <span key={key++} className="team-chip">
          {todoTitle}
        </span>,
      );
    } else {
      const raw = mentionRaw;
      // Lookup the resolved member so we can flag "@you" vs others differently.
      const target = members.find((m) => lower(m.display_name) === raw.toLowerCase());
      const isMe = !!target && target.user_id === myUserId;
      nodes.push(
        <span
          key={key++}
          className={`team-mention${isMe ? " is-me" : ""}${target ? "" : " is-unknown"}`}
        >
          @{raw}
        </span>,
      );
    }
    cursor = idx + match[0].length;
  }
  if (cursor < content.length) {
    nodes.push(<span key={key++}>{content.slice(cursor)}</span>);
  }
  return nodes.length ? nodes : [<span key={0}>{content}</span>];
}

// Settings, the invite link and Archive (owner only). Archive is here as well as at the
// bottom of the settings page because this is where people look for it first.
function HeaderMenu({
  group,
  groupId,
  isOwner,
  isManager,
  onArchived,
}: {
  group: Group;
  groupId: string;
  isOwner: boolean;
  isManager: boolean;
  onArchived: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const inviteUrl =
    group.invite_token && typeof window !== "undefined"
      ? `${window.location.origin}/g/${group.slug}/${group.invite_token}`
      : null;

  const handleCopyInvite = useCallback(async () => {
    if (!inviteUrl) return;
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch (err) {
      // The browser can refuse the clipboard. The same link can be copied by hand in team settings.
      console.error("Copying the invite link failed", err);
    }
  }, [inviteUrl]);

  const handleArchive = useCallback(async () => {
    if (!groupId) return;
    if (
      !window.confirm(
        `Archive “${group.name}”? Members will no longer see it. Its messages are kept, but nobody can post. You cannot undo this here.`,
      )
    ) {
      return;
    }
    setArchiving(true);
    try {
      await apiDelete(`/api/groups/${groupId}`);
      invalidate("/api/groups/");
      onArchived();
    } catch (e) {
      console.error("Archiving the team failed", e);
      window.alert("The team was not archived. Try again.");
    } finally {
      setArchiving(false);
    }
  }, [groupId, group.name, onArchived]);

  return (
    <div className="team-menu-wrap" ref={wrapRef}>
      <button
        type="button"
        className="team-icon-btn"
        aria-label="More team actions"
        aria-haspopup="menu"
        aria-expanded={open}
        title="More actions"
        onClick={() => setOpen((o) => !o)}
      >
        <MoreHorizontal size={16} aria-hidden="true" />
      </button>
      {open && (
        <ul className="team-menu" role="menu">
          {isManager && (
            <li role="none">
              <Link
                href={`/dashboard/groups/${groupId}/settings`}
                className="team-menu-item"
                role="menuitem"
                onClick={() => setOpen(false)}
              >
                <SettingsIcon size={14} aria-hidden="true" />
                Team settings
              </Link>
            </li>
          )}
          {inviteUrl && (
            <li role="none">
              <button
                type="button"
                className="team-menu-item"
                role="menuitem"
                onClick={() => void handleCopyInvite()}
              >
                {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                {copied ? "Link copied" : "Copy invite link"}
              </button>
            </li>
          )}
          {isOwner && (
            <>
              <li className="team-menu-rule" role="separator" />
              <li role="none">
                <button
                  type="button"
                  className="team-menu-item is-danger"
                  role="menuitem"
                  onClick={() => void handleArchive()}
                  disabled={archiving}
                >
                  <Archive size={14} aria-hidden="true" />
                  {archiving ? "Archiving…" : "Archive team"}
                </button>
              </li>
            </>
          )}
        </ul>
      )}
    </div>
  );
}

// The brief is read only when its panel is first opened, so the team's first paint stays
// light. It is not polled afterwards: saving it, or "Read again", reads it afresh.
interface GroupBriefData {
  exists: boolean;
  doc_id?: string;
  url?: string;
  content?: string;
  description?: string;
  error?: string;
}

function GroupRightRail({
  groupId,
  members,
  currentUserId,
  isManager,
  isOwner,
  open,
  tab,
  onClose,
}: {
  groupId: string;
  members: Member[];
  currentUserId: string | undefined;
  isManager: boolean;
  isOwner: boolean;
  open: boolean;
  tab: PanelId;
  onClose: () => void;
}) {
  const [brief, setBrief] = useState<GroupBriefData | null>(null);
  const [briefLoading, setBriefLoading] = useState(false);
  const [briefError, setBriefError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [initing, setIniting] = useState(false);
  const currentMember = members.find((m) => m.user_id === currentUserId);
  const canReadGroupBrief = currentMember?.role === "owner" || currentMember?.permissions?.can_see_group_brief !== false;
  const canUseSchedule = currentMember?.role === "owner" || currentMember?.permissions?.can_query_calendar === true;

  // Fetch on first tab-switch to Brief. The fetched payload is cached in
  // local state for the lifetime of the page; users who want a refresh
  // hit the explicit "Reload" button.
  useEffect(() => {
    if (tab !== "brief" || !groupId || brief !== null || !canReadGroupBrief) return;
    let cancelled = false;
    (async () => {
      setBriefLoading(true);
      setBriefError(null);
      try {
        const data = await apiGet<GroupBriefData>(`/api/groups/${groupId}/brief`);
        if (!cancelled) setBrief(data);
      } catch (e) {
        if (!cancelled) {
          console.error("Loading the team brief failed", e);
          setBriefError("The brief did not load. Try again.");
        }
      } finally {
        if (!cancelled) setBriefLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [tab, groupId, brief, canReadGroupBrief]);

  const reloadBrief = useCallback(async () => {
    setBrief(null);
    setBriefError(null);
    setBriefLoading(true);
    try {
      const data = await apiGet<GroupBriefData>(`/api/groups/${groupId}/brief`, {
        noCache: true,
      });
      setBrief(data);
    } catch (e) {
      console.error("Loading the team brief failed", e);
      setBriefError("The brief did not load. Try again.");
    } finally {
      setBriefLoading(false);
    }
  }, [groupId]);

  const handleInit = useCallback(async () => {
    setIniting(true);
    setBriefError(null);
    try {
      await apiPost(`/api/groups/${groupId}/brief/init`, {});
      invalidate(`/api/groups/${groupId}/brief`);
      await reloadBrief();
    } catch (e) {
      console.error("Starting the team brief failed", e);
      setBriefError("The brief was not started. Try again.");
    } finally {
      setIniting(false);
    }
  }, [groupId, reloadBrief]);

  const handleSave = useCallback(async () => {
    setSaving(true);
    setBriefError(null);
    try {
      await apiPatch(`/api/groups/${groupId}/brief`, { content: editDraft });
      invalidate(`/api/groups/${groupId}/brief`);
      setEditing(false);
      await reloadBrief();
    } catch (e) {
      console.error("Saving the team brief failed", e);
      setBriefError("The brief did not save. Try again.");
    } finally {
      setSaving(false);
    }
  }, [editDraft, groupId, reloadBrief]);

  const PANEL_TITLE: Record<typeof tab, string> = {
    people: "Members",
    brief: "Brief",
    schedule: "Schedule",
    memory: "Memory",
    tasks: "To-dos",
  };

  return (
    <aside className={`team-rail${tab === "tasks" ? " team-rail--wide" : ""}${open ? " is-open" : ""}`}>
      <div className="team-rail-head">
        <h2 className="team-h">
          {PANEL_TITLE[tab]}
          {tab === "people" && <i>{members.length}</i>}
        </h2>
        <button type="button" className="team-icon-btn" onClick={onClose} aria-label="Close this panel">
          <X size={15} aria-hidden="true" />
        </button>
      </div>

      <div className="team-rail-body">
        {tab === "people" ? (
          <>
            <ul className="team-rows">
              {members.map((m) => (
                <li key={m.user_id} className="team-person">
                  <Avatar
                    size="sm"
                    name={m.display_name}
                    src={m.avatar_url || undefined}
                    variant="accent"
                  />
                  <div className="team-person-who">
                    <b>
                      {m.display_name}
                      {m.user_id === currentUserId && <span className="pd-pill">You</span>}
                    </b>
                    <small>{ROLE_LABEL[m.role]}</small>
                  </div>
                </li>
              ))}
            </ul>
            {isManager && (
              <>
                <h3 className="team-h team-rail-h">Invite by name</h3>
                <InvitePeoplePanel
                  groupId={groupId}
                  canInvite={isManager}
                  showHint={false}
                  compact
                />
                <Link href={`/dashboard/groups/${groupId}/settings`} className="pd-btn team-rail-link">
                  Open team settings
                </Link>
              </>
            )}
          </>
        ) : tab === "schedule" ? (
          <GroupSchedulePane groupId={groupId} canUseSchedule={canUseSchedule} />
        ) : tab === "memory" ? (
          <GroupMemoryPane groupId={groupId} canEdit={isManager} />
        ) : tab === "tasks" ? (
          <GroupTasksPane groupId={groupId} />
        ) : !canReadGroupBrief ? (
          <div className="team-pane">
            <p className="team-note">
              You cannot read this team&rsquo;s brief. Ask an owner or admin to switch on{" "}
              <b>Use the team brief</b> for you in team settings.
            </p>
          </div>
        ) : (
          <div className="team-pane">
            {briefError && (
              <p className="team-alert" role="alert">
                {briefError}
              </p>
            )}
            {briefLoading && !brief ? (
              <WaitLine className="team-wait" label="Loading" />
            ) : !brief ? null : !brief.exists ? (
              <div className="team-none">
                <b>No team brief yet</b>
                <p>
                  The owner can start one. It is a Google Doc only members can see, and every
                  replica here reads it to understand the team.
                </p>
                {isOwner ? (
                  <button
                    type="button"
                    className="pd-btn pd-btn--primary"
                    onClick={() => void handleInit()}
                    disabled={initing}
                  >
                    {initing ? "Starting…" : "Start the team brief"}
                  </button>
                ) : (
                  <p>Ask the team owner to start one.</p>
                )}
              </div>
            ) : editing ? (
              <>
                <textarea
                  className="team-input team-brief-edit"
                  value={editDraft}
                  onChange={(e) => setEditDraft(e.target.value)}
                  rows={14}
                  maxLength={50000}
                  aria-label="Team brief"
                  autoFocus
                />
                <div className="team-pane-acts">
                  <button type="button" className="pd-btn" onClick={() => setEditing(false)} disabled={saving}>
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="pd-btn pd-btn--primary"
                    onClick={() => void handleSave()}
                    disabled={saving}
                  >
                    {saving ? "Saving…" : "Save"}
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="team-brief">
                  {brief.content?.trim() || (
                    <span className="team-brief-empty">
                      The brief is empty. {isManager && "Edit it to tell replicas about the team."}
                    </span>
                  )}
                </div>
                <div className="team-pane-acts">
                  {brief.url && (
                    <a href={brief.url} target="_blank" rel="noopener noreferrer" className="pd-btn">
                      <ExternalLink size={14} aria-hidden="true" />
                      Open in Google Docs
                    </a>
                  )}
                  {isManager && (
                    <button
                      type="button"
                      className="pd-btn pd-btn--primary"
                      onClick={() => {
                        setEditDraft(brief.content || "");
                        setEditing(true);
                      }}
                    >
                      Edit
                    </button>
                  )}
                  <button
                    type="button"
                    className="pd-btn"
                    onClick={() => void reloadBrief()}
                    title="Read it again from Google Docs"
                  >
                    <RefreshCw size={14} aria-hidden="true" />
                    Read again
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}

interface AvailMember {
  user_id: string;
  display_name: string;
  has_calendar: boolean;
  busy: Array<{ start: string; end: string }>;
  error: string | null;
}

interface CommonSlot {
  start: string;
  end: string;
  participants: string[];
}

interface AvailabilityResponse {
  window: { start: string; end: string };
  members: AvailMember[];
  common_slots: CommonSlot[];
  duration_minutes: number;
}

const DURATION_OPTIONS: Array<{ label: string; value: number }> = [
  { label: "30 min", value: 30 },
  { label: "45 min", value: 45 },
  { label: "1 hour", value: 60 },
];
const RANGE_OPTIONS: Array<{ label: string; days: number }> = [
  { label: "Next 3 days", days: 3 },
  { label: "Next 7 days", days: 7 },
  { label: "Next 14 days", days: 14 },
];

function GroupSchedulePane({
  groupId,
  canUseSchedule,
}: {
  groupId: string;
  canUseSchedule: boolean;
}) {
  const [days, setDays] = useState(7);
  const [duration, setDuration] = useState(30);
  const [data, setData] = useState<AvailabilityResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [proposingSlot, setProposingSlot] = useState<CommonSlot | null>(null);

  const tzOffsetMinutes = useMemo(() => {
    // getTimezoneOffset returns minutes WEST of UTC (positive for west).
    // We pass the inverse so the backend's local-time projection adds the
    // right number of minutes to a UTC cursor.
    if (typeof window === "undefined") return 0;
    return -new Date().getTimezoneOffset();
  }, []);

  const fetchAvailability = useCallback(async () => {
    if (!groupId) return;
    setLoading(true);
    setError(null);
    try {
      const start = new Date();
      // Start tomorrow morning local — looking at today's availability is
      // rarely useful and clutters the slot list with already-past times.
      start.setHours(0, 0, 0, 0);
      start.setDate(start.getDate() + 1);
      const end = new Date(start);
      end.setDate(end.getDate() + days);
      const qs = new URLSearchParams({
        start: start.toISOString(),
        end: end.toISOString(),
        duration_minutes: String(duration),
        tz_offset_minutes: String(tzOffsetMinutes),
      });
      const r = await apiGet<AvailabilityResponse>(
        `/api/groups/${groupId}/availability?${qs.toString()}`,
      );
      setData(r);
    } catch (e) {
      console.error("Checking the team's calendars failed", e);
      setError("The calendars could not be checked. Try again.");
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [groupId, days, duration, tzOffsetMinutes]);

  const noCalMembers = useMemo(() => {
    return (data?.members || []).filter((m) => !m.has_calendar);
  }, [data]);

  if (!canUseSchedule) {
    return (
      <div className="team-pane">
        <div className="team-hint">
          <Lock size={16} aria-hidden="true" />
          <span>
            <b>Calendar checks are off for you</b>
            <small>Ask an owner or admin to switch them on for you in team settings.</small>
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className="team-pane">
      <div className="team-sched-form">
        <span className="team-select">
          <select
            className="team-input"
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
            aria-label="Days to look at"
          >
            {RANGE_OPTIONS.map((r) => (
              <option key={r.days} value={r.days}>
                {r.label}
              </option>
            ))}
          </select>
          <ChevronDown size={14} aria-hidden="true" />
        </span>
        <span className="team-select">
          <select
            className="team-input"
            value={duration}
            onChange={(e) => setDuration(Number(e.target.value))}
            aria-label="Length of the meeting"
          >
            {DURATION_OPTIONS.map((d) => (
              <option key={d.value} value={d.value}>
                {d.label}
              </option>
            ))}
          </select>
          <ChevronDown size={14} aria-hidden="true" />
        </span>
        <button
          type="button"
          className="pd-btn pd-btn--primary"
          onClick={() => void fetchAvailability()}
          disabled={loading}
        >
          <Calendar size={14} aria-hidden="true" />
          {loading ? "Looking…" : data ? "Look again" : "Find times"}
        </button>
      </div>

      {error && (
        <p className="team-alert" role="alert">
          {error}
        </p>
      )}

      {data && (
        <>
          {noCalMembers.length > 0 && (
            <p className="team-note team-note--wait">
              No calendar for {noCalMembers.map((m) => m.display_name).join(", ")}. They are left
              out when looking for a time that suits everyone.
            </p>
          )}
          {data.common_slots.length === 0 ? (
            <p className="team-wait">
              No time in the next {days} day{days === 1 ? "" : "s"} suits everyone with a calendar.
              Try more days or a shorter meeting.
            </p>
          ) : (
            <ul className="team-rows team-slots">
              {data.common_slots.map((s) => (
                <li key={s.start} className="team-slot">
                  <div>
                    <b>{formatSlotWhen(s.start, s.end)}</b>
                    <small>
                      {s.participants.length} member{s.participants.length === 1 ? "" : "s"} free
                    </small>
                  </div>
                  <button type="button" className="pd-btn" onClick={() => setProposingSlot(s)}>
                    <CalendarPlus size={14} aria-hidden="true" />
                    Propose
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {!data && !loading && (
        <div className="team-hint">
          <Calendar size={16} aria-hidden="true" />
          <span>
            <b>Find a time that suits everyone</b>
            <small>
              Connected calendars are checked. Members without one can still answer the invite.
            </small>
          </span>
        </div>
      )}

      {proposingSlot && (
        <ProposeMeetingModal
          groupId={groupId}
          slot={proposingSlot}
          onClose={() => setProposingSlot(null)}
          onProposed={() => {
            setProposingSlot(null);
            // The slot just used must not be offered again.
            void fetchAvailability();
          }}
        />
      )}
    </div>
  );
}

function formatSlotWhen(start: string, end: string): string {
  const s = new Date(start);
  const e = new Date(end);
  const sameDay =
    s.getFullYear() === e.getFullYear() &&
    s.getMonth() === e.getMonth() &&
    s.getDate() === e.getDate();
  const day = s.toLocaleDateString([], {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  const sTime = s.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const eTime = e.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (sameDay) return `${day}, ${sTime} to ${eTime}`;
  const dayEnd = e.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
  return `${day} ${sTime} to ${dayEnd} ${eTime}`;
}

function ProposeMeetingModal({
  groupId,
  slot,
  onClose,
  onProposed,
}: {
  groupId: string;
  slot: CommonSlot;
  onClose: () => void;
  onProposed: () => void;
}) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [location, setLocation] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const tz = useMemo(
    () =>
      typeof Intl !== "undefined"
        ? Intl.DateTimeFormat().resolvedOptions().timeZone
        : undefined,
    [],
  );

  const handleSubmit = useCallback(async () => {
    if (!title.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      await apiPost(`/api/groups/${groupId}/meetings`, {
        title: title.trim(),
        start: slot.start,
        end: slot.end,
        description: description.trim() || undefined,
        location: location.trim() || undefined,
        time_zone: tz,
      });
      // Drop the cached availability and messages so the chat sees the
      // new system-channel proposal and the Schedule pane removes the
      // now-booked slot from the common-slots list.
      invalidate(`/api/groups/${groupId}/availability`);
      invalidate(`/api/groups/${groupId}/messages`);
      onProposed();
    } catch (e) {
      console.error("Proposing a team meeting failed", e);
      setError("The meeting was not proposed. Try again.");
    } finally {
      setSubmitting(false);
    }
  }, [title, description, location, tz, slot, groupId, onProposed]);

  return (
    <div className="team-veil" onClick={onClose} role="presentation">
      <div
        className="team-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="propose-meeting-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="propose-meeting-title" className="pd-h">Propose a meeting</h2>
        <p className="team-modal-sub">
          {formatSlotWhen(slot.start, slot.end)}. Invites go to {slot.participants.length} member
          {slot.participants.length === 1 ? "" : "s"}.
        </p>

        <div className="team-form">
          <div className="team-field">
            <label className="team-label" htmlFor="pm-title">Title</label>
            <input
              id="pm-title"
              autoFocus
              className="team-input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Sprint demo, kickoff, weekly catch-up"
              maxLength={200}
            />
          </div>

          <div className="team-field">
            <label className="team-label" htmlFor="pm-desc">
              Description <i>optional</i>
            </label>
            <textarea
              id="pm-desc"
              className="team-input"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={2}
              maxLength={2000}
            />
          </div>

          <div className="team-field">
            <label className="team-label" htmlFor="pm-loc">
              Place or link <i>optional</i>
            </label>
            <input
              id="pm-loc"
              className="team-input"
              value={location}
              onChange={(e) => setLocation(e.target.value)}
              placeholder="A room or a video link"
              maxLength={200}
            />
          </div>

          {error && (
            <p className="team-alert" role="alert">
              {error}
            </p>
          )}
        </div>

        <div className="team-modal-foot">
          <button type="button" className="pd-btn" onClick={onClose} disabled={submitting}>
            Cancel
          </button>
          <button
            type="button"
            className="pd-btn pd-btn--primary"
            onClick={() => void handleSubmit()}
            disabled={!title.trim() || submitting}
          >
            {submitting ? "Sending…" : "Send invites"}
          </button>
        </div>
      </div>
    </div>
  );
}

// Team memory: short lines every member's persona must keep to when it answers in this
// team. Every member can read them; owners and admins change them.
interface GroupConstraint {
  id: string;
  kind: "fact" | "rule" | "voice";
  text: string;
  created_by_user_id: string | null;
  created_at: string;
}

const KIND_LABEL: Record<GroupConstraint["kind"], string> = {
  fact: "Fact",
  rule: "Rule",
  voice: "Voice",
};

const KIND_HEADING: Record<GroupConstraint["kind"], string> = {
  fact: "Facts",
  rule: "Rules",
  voice: "Voice",
};

const KIND_HELP: Record<GroupConstraint["kind"], string> = {
  fact: "Something the team has agreed on. For example: our launch is on 20 May.",
  rule: "Something to avoid. For example: do not quote prices to people outside the team.",
  voice: "How to sound. For example: warm but exact.",
};

function GroupMemoryPane({
  groupId,
  canEdit,
}: {
  groupId: string;
  canEdit: boolean;
}) {
  const [items, setItems] = useState<GroupConstraint[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [draftKind, setDraftKind] = useState<GroupConstraint["kind"]>("rule");
  const [draftText, setDraftText] = useState("");
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    if (!groupId) return;
    let cancelled = false;
    (async () => {
      try {
        const r = await apiGet<{ constraints: GroupConstraint[] }>(
          `/api/groups/${groupId}/constraints`,
        );
        if (cancelled) return;
        setItems(r.constraints);
      } catch (e) {
        if (cancelled) return;
        console.error("Loading the team's memory failed", e);
        setError("The team's memory did not load. Open this panel again to retry.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [groupId]);

  const handleAdd = useCallback(async () => {
    const text = draftText.trim();
    if (!text) return;
    setAdding(true);
    setError(null);
    try {
      const r = await apiPost<{ constraint: GroupConstraint }>(
        `/api/groups/${groupId}/constraints`,
        { kind: draftKind, text },
      );
      if (r.constraint) setItems((prev) => [...(prev || []), r.constraint]);
      invalidate(`/api/groups/${groupId}/constraints`);
      setDraftText("");
    } catch (e) {
      console.error("Adding a line to the team's memory failed", e);
      setError("That was not added. Try again.");
    } finally {
      setAdding(false);
    }
  }, [groupId, draftKind, draftText]);

  const handleRemove = useCallback(
    async (id: string) => {
      const prev = items;
      setItems((cur) => (cur ? cur.filter((c) => c.id !== id) : cur));
      try {
        await apiDelete(`/api/groups/${groupId}/constraints/${id}`);
        invalidate(`/api/groups/${groupId}/constraints`);
      } catch (e) {
        console.error("Removing a line from the team's memory failed", e);
        setItems(prev);
        setError("That was not removed. Try again.");
      }
    },
    [groupId, items],
  );

  return (
    <div className="team-pane">
      <p className="team-pane-intro">
        What every member&rsquo;s replica keeps in mind when it answers in this team. One line each.
      </p>

      {error && (
        <p className="team-alert" role="alert">
          {error}
        </p>
      )}

      {loading ? (
        <WaitLine className="team-wait" label="Loading" />
      ) : !items || items.length === 0 ? (
        <p className="team-wait">
          Nothing here yet. {canEdit ? "Add the first line below." : "Ask the owner to add the team's rules."}
        </p>
      ) : (
        (["rule", "fact", "voice"] as const).map((k) => {
          const inKind = items.filter((c) => c.kind === k);
          if (inKind.length === 0) return null;
          return (
            <section key={k} className="team-pane-group">
              <h3 className="team-h">{KIND_HEADING[k]}</h3>
              <ul className="team-rows">
                {inKind.map((c) => (
                  <li key={c.id} className="team-line">
                    <span>{c.text}</span>
                    {canEdit && (
                      <button
                        type="button"
                        className="team-icon-btn team-icon-btn--sm"
                        onClick={() => void handleRemove(c.id)}
                        aria-label={`Remove "${c.text}"`}
                        title="Remove"
                      >
                        <X size={14} aria-hidden="true" />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          );
        })
      )}

      {canEdit && (
        <div className="team-form team-pane-add">
          <div className="team-field">
            <span className="team-label" id="gm-kind">Add a line</span>
            <div className="pd-seg team-seg-fill" role="group" aria-labelledby="gm-kind">
              {(["rule", "fact", "voice"] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  className={draftKind === k ? "is-on" : undefined}
                  aria-pressed={draftKind === k}
                  onClick={() => setDraftKind(k)}
                >
                  {KIND_LABEL[k]}
                </button>
              ))}
            </div>
            <p className="team-help">{KIND_HELP[draftKind]}</p>
          </div>
          <textarea
            className="team-input"
            value={draftText}
            onChange={(e) => setDraftText(e.target.value)}
            placeholder="One sentence. The sharper, the better."
            aria-label={`New ${KIND_LABEL[draftKind].toLowerCase()}`}
            rows={2}
            maxLength={400}
          />
          <div className="team-pane-acts">
            <button
              type="button"
              className="pd-btn pd-btn--primary"
              onClick={() => void handleAdd()}
              disabled={adding || !draftText.trim()}
            >
              {adding ? "Adding…" : "Add"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

interface GroupTodo {
  id: string;
  title: string;
  done: boolean;
  user_id: string;
  assignee_name: string;
  assigned_by_name?: string | null;
}

function GroupTasksPane({ groupId }: { groupId: string }) {
  const [todos, setTodos] = useState<GroupTodo[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!groupId) return;
    let cancelled = false;
    (async () => {
      try {
        const r = await apiGet<{ todos: GroupTodo[] }>(`/api/groups/${groupId}/todos`);
        if (!cancelled) setTodos(r.todos);
      } catch (e) {
        if (!cancelled) {
          console.error("Loading the team's to-dos failed", e);
          setError("The to-dos did not load. Open this panel again to retry.");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [groupId]);

  return (
    <div className="team-pane">
      <p className="team-pane-intro">
        To-dos given in this team. Every member can see them. To give one, mention someone and
        say what to do, for example &ldquo;write the outline, assign it to @Name&rdquo;.
      </p>

      {error && (
        <p className="team-alert" role="alert">
          {error}
        </p>
      )}

      {todos === null ? (
        !error && <WaitLine className="team-wait" label="Loading" />
      ) : todos.length === 0 ? (
        <p className="team-wait">No to-dos here yet.</p>
      ) : (
        <ul className="team-rows">
          {todos.map((t) => (
            <li key={t.id} className={t.done ? "team-todo is-done" : "team-todo"}>
              <span className={t.done ? "team-tick is-on" : "team-tick"} aria-hidden="true">
                {t.done && <Check size={11} strokeWidth={3} />}
              </span>
              <span className="team-todo-body">
                <span className="team-todo-title">
                  {t.title}
                  {t.done && <span className="team-sr"> (done)</span>}
                </span>
                <small>
                  {t.assignee_name}
                  {t.assigned_by_name ? `, from ${t.assigned_by_name}` : ""}
                </small>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function GroupShareButton({ userId }: { userId?: string }) {
  const [copied, setCopied] = useState(false);
  const url = userId && typeof window !== "undefined" ? `${window.location.origin}/p/${userId}` : null;
  const handle = useCallback(async () => {
    if (!url) return;
    try {
      if (navigator.share) {
        await navigator.share({ url, title: "My Playdeck replica" });
        return;
      }
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch (err) {
      // Closing the share sheet without choosing anything also ends up here.
      if (err instanceof DOMException && err.name === "AbortError") return;
      console.error("Sharing the persona link failed", err);
    }
  }, [url]);
  const label = copied ? "Link copied" : "Share my replica";
  return (
    <button type="button" onClick={handle} className="team-icon-btn" disabled={!url} aria-label={label} title={label}>
      {copied ? <Check size={16} aria-hidden="true" /> : <Share2 size={16} aria-hidden="true" />}
    </button>
  );
}

function PendingRepliesBar({
  pending,
  members,
}: {
  pending: Array<{ userId: string; expiresAt: number }>;
  members: Member[];
}) {
  if (!pending.length) return null;
  return (
    <ul className="team-msgs team-answering" role="status" aria-live="polite">
      {pending.map((p) => {
        const m = members.find((mm) => mm.user_id === p.userId);
        const name = m?.display_name || "A replica";
        return (
          <li key={p.userId} className="team-msg team-msg--agent">
            <span className="team-msg-face" aria-hidden="true">
              <Avatar size="sm" name={name} src={m?.avatar_url || undefined} variant="accent" />
            </span>
            <div className="team-msg-body">
              <div className="team-msg-who">
                {name}
                <span className="pd-pill team-pill" title={`Replica speaking for ${name}`}>
                  <Sparkles size={11} aria-hidden="true" />
                  Replica
                </span>
              </div>
              <div className="team-bubble">
                <span className="team-sr">Writing an answer</span>
                <span className="team-typing" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </span>
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
