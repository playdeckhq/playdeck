/**
 * The owner's channels for their agent (services/api/api/agent_channels.py): the agent's own Telegram bot today. The
 * API finds the owner's agent from the sign-in, so nothing here names an agent.
 */
import { apiDelete, apiGet, apiPost } from "./api";

export interface TelegramChannel {
  /** False when Telegram bots for agents are not set up on this server. */
  available: boolean;
  linked: boolean;
  /** The bot's username, without the @. Only while linked. */
  bot_username: string | null;
  /** Unix milliseconds, like every time below. */
  linked_at: number | null;
  /** When an open link stops working, while one is open and no bot is linked yet. */
  pending_expires_at: number | null;
}

export interface AgentChannels {
  name: string;
  telegram: TelegramChannel;
  /** Whether the owner connected their own Telegram on the Vault page. Only that account can make the agent's bot. */
  owner_telegram_connected: boolean;
}

export interface TelegramLink {
  name: string;
  /** A t.me/newbot link: Telegram opens it and asks the owner to confirm the new bot. */
  link: string;
  expires_at: number;
}

export function getChannels(): Promise<AgentChannels> {
  return apiGet<AgentChannels>("/api/agent/channels", { noCache: true });
}

export function startTelegramLink(): Promise<TelegramLink> {
  return apiPost<TelegramLink>("/api/agent/channels/telegram/link", {});
}

export function unlinkTelegram(): Promise<{ name: string; unlinked: boolean; bot_username: string | null }> {
  return apiDelete<{ name: string; unlinked: boolean; bot_username: string | null }>("/api/agent/channels/telegram");
}

/*
 * Matches the one kind of link the page opens: Telegram's own newbot address, https://t.me/newbot/ and then the rest.
 * The API checks the whole link; this keeps the page from ever opening anything else, whatever an answer holds.
 */
const NEWBOT_LINK = /^https:\/\/t\.me\/newbot\//;

export function isNewbotLink(link: string): boolean {
  return NEWBOT_LINK.test(link);
}

/* Matches a Telegram bot username: a letter, then letters, digits and "_", 5 to 32 characters in all. */
const BOT_USERNAME = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;

/** The bot's own chat in Telegram, or null when the username is not one. */
export function botChatLink(username: string): string | null {
  return BOT_USERNAME.test(username) ? `https://t.me/${username}` : null;
}

/** A moment as the owner reads it, in their local time. */
export function momentWords(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}
