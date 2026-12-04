/**
 * Text going to and from Telegram: cutting a reply into messages Telegram takes, cutting what a sender wrote to the
 * channel event's limits, and the username suggested for a new bot. Pure, so the tests cover every edge.
 */

import type { TelegramUser } from "./telegram-api";

/*
 * sendMessage takes 1-4096 characters of text (core.telegram.org/bots/api#sendmessage). Counted here in UTF-16 code
 * units, which is never fewer than Telegram's characters, so a part that fits here fits there.
 */
export const MAX_MESSAGE_UNITS = 4096;
/* A part may end this far before the limit when that lets it end at a paragraph, a line or a word. */
const BREAK_WINDOW_UNITS = 1024;

/** The channel event's limits (the channel event contract, services/api/api/channel_events.py): text in code points, as the API counts them. */
export const MAX_EVENT_TEXT_CHARS = 4000;
export const MAX_SENDER_NAME_CHARS = 64;

/**
 * Cut `text` into messages of at most MAX_MESSAGE_UNITS each, preferring to end a part at a blank line, then a line
 * end, then a space, and never inside a surrogate pair. Parts are trimmed; parts with nothing left are dropped,
 * since Telegram refuses an empty message.
 */
export function splitForTelegram(text: string): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > MAX_MESSAGE_UNITS) {
    const cut = cutPoint(rest);
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length > 0) parts.push(rest);
  return parts.filter((part) => part.length > 0);
}

function cutPoint(text: string): number {
  const window = text.slice(0, MAX_MESSAGE_UNITS);
  const earliest = MAX_MESSAGE_UNITS - BREAK_WINDOW_UNITS;
  for (const separator of ["\n\n", "\n", " "]) {
    const at = window.lastIndexOf(separator);
    if (at >= earliest) return at + separator.length;
  }
  // No break near the end: cut at the limit, one unit earlier when that would split a surrogate pair.
  const last = text.charCodeAt(MAX_MESSAGE_UNITS - 1);
  return last >= 0xd800 && last <= 0xdbff ? MAX_MESSAGE_UNITS - 1 : MAX_MESSAGE_UNITS;
}

/** The first `max` code points of `text`, so a character outside the BMP is never cut in half. */
export function clipCodePoints(text: string, max: number): string {
  const points = [...text];
  return points.length <= max ? text : points.slice(0, max).join("");
}

/*
 * Matches characters that would make a name or a message read differently from what it holds: C0 and C1 control
 * characters (NUL included), zero-width spaces and joiners, and the bidirectional embedding, override and isolate
 * marks that can make text run backwards.
 */
const INVISIBLE_PATTERN = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g;

/** A sender's display name for the channel event: their name, or their @username, cleaned and cut to 64 characters. */
export function senderName(user: TelegramUser): string {
  const full = [user.firstName, user.lastName ?? ""].join(" ").replace(INVISIBLE_PATTERN, "").trim();
  const name = full.length > 0 ? full : user.username !== null ? `@${user.username}` : "";
  return clipCodePoints(name, MAX_SENDER_NAME_CHARS);
}

/* Matches a NUL character: the API refuses text that holds one, and a message never needs it. */
const NUL_PATTERN = /\u0000/g;

/** What a sender wrote, as the channel event carries it: no NUL, at most MAX_EVENT_TEXT_CHARS code points. */
export function eventText(text: string): string {
  return clipCodePoints(text.replace(NUL_PATTERN, ""), MAX_EVENT_TEXT_CHARS);
}

/*
 * Telegram usernames are 5 to 32 characters of a-z, 0-9 and "_", and a bot's must end in "bot"
 * (KeyboardButtonRequestManagedBot, suggested_username). The suggestion is the agent's name, a random code so it is
 * not taken already, then "_bot"; the owner can change it in Telegram before confirming.
 */
const MAX_USERNAME_CHARS = 32;
const USERNAME_SUFFIX = "_bot";
export const LINK_CODE_CHARS = 6;
/* 32 symbols, so 5 random bits pick one with no bias. */
const CODE_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** A random code of LINK_CODE_CHARS lower-case letters and digits. */
export function randomCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(LINK_CODE_CHARS));
  return [...bytes].map((byte) => CODE_ALPHABET.charAt(byte & 31)).join("");
}

/* Matches text that starts with a lower-case letter, as a Telegram username must. */
const STARTS_WITH_LETTER = /^[a-z]/;

/** The username suggested for an agent's new bot, from its name and a random code. */
export function suggestedUsername(agent: string, code: string): string {
  const room = MAX_USERNAME_CHARS - (1 + code.length + USERNAME_SUFFIX.length);
  // Agent names use "-", which usernames do not have, and may start with a digit, which a username may not.
  let slug = agent.replaceAll("-", "_");
  if (!STARTS_WITH_LETTER.test(slug)) slug = `a${slug}`;
  slug = slug.slice(0, room);
  while (slug.endsWith("_")) slug = slug.slice(0, -1);
  return `${slug}_${code}${USERNAME_SUFFIX}`;
}
