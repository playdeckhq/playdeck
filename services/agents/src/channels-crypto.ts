/**
 * Secrets of the agents' channels (plan 4.10): each agent's Telegram bot token, its Slack bot token and its open
 * Discord interaction tokens are kept sealed in its own AgentChannels object, under a key derived from the Worker
 * secret CHANNEL_TOKEN_KEY, and the manager bot's webhook secret is derived from the same secret. WebCrypto only.
 * Nothing here logs, and nothing returns a token except `openToken`, whose only callers hand it straight to the
 * channel it belongs to. Each kind of token is sealed under its own context (AES-GCM additional data), so one kind
 * never opens as another, though all share the one AES key.
 */

/*
 * A CHANNEL_TOKEN_KEY shorter than this is refused, so a typo or a test value never guards hosted tokens. 32
 * characters is the shortest output of the usual generators (`openssl rand -hex 16`), as for BODY_KEYS (src/auth.ts).
 */
export const MIN_CHANNEL_KEY_CHARS = 32;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/*
 * HKDF needs no secret salt when the input key already has full entropy (RFC 5869, section 3.1); a fixed one names
 * this use, so the same CHANNEL_TOKEN_KEY could never yield the same bytes for another purpose.
 */
const HKDF_SALT = encoder.encode("playdeck-agents channels v1");
const TOKEN_KEY_INFO = encoder.encode("telegram bot token");
const MANAGER_SECRET_INFO = encoder.encode("telegram manager webhook secret");

/* AES-GCM's standard nonce length (NIST SP 800-38D): 96 bits, random for every seal. */
const IV_BYTES = 12;
/* 32 random bytes, 43 base64url characters: inside Telegram's 1-256 characters of A-Z, a-z, 0-9, _ and - for secret_token. */
const SECRET_BYTES = 32;

export interface ChannelKeys {
  /** AES-GCM 256, encrypt and decrypt only, never extractable. */
  readonly tokenKey: CryptoKey;
  /** The secret_token of the manager bot's webhook, the same on every isolate for one CHANNEL_TOKEN_KEY. */
  readonly managerWebhookSecret: string;
}

/** A bot token sealed with AES-GCM. `iv` and `data` are base64. */
export interface SealedToken {
  readonly v: 1;
  readonly iv: string;
  readonly data: string;
}

export type OpenedToken = { readonly ok: true; readonly token: string } | { readonly ok: false; readonly reason: "unreadable" };

/** The keys for one CHANNEL_TOKEN_KEY, or null when it is missing or too short (the routes answer 503). */
export async function deriveChannelKeys(secret: string | undefined): Promise<ChannelKeys | null> {
  if (secret === undefined || secret.length < MIN_CHANNEL_KEY_CHARS) return null;
  const material = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey", "deriveBits"]);
  const tokenKey = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: HKDF_SALT, info: TOKEN_KEY_INFO },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: HKDF_SALT, info: MANAGER_SECRET_INFO },
    material,
    SECRET_BYTES * 8,
  );
  return { tokenKey, managerWebhookSecret: base64Url(new Uint8Array(bits)) };
}

let cached: { readonly secret: string | undefined; readonly keys: Promise<ChannelKeys | null> } | null = null;

/** deriveChannelKeys, kept for the last secret seen, so a webhook does not run HKDF on every update. */
export function channelKeysFor(secret: string | undefined): Promise<ChannelKeys | null> {
  if (cached === null || cached.secret !== secret) cached = { secret, keys: deriveChannelKeys(secret) };
  return cached.keys;
}

/**
 * Seal `token` for one agent's bot. `context` is authenticated with it (AES-GCM additional data), so a sealed token
 * copied into another agent's object, or onto another bot, does not open there.
 */
export async function sealToken(key: CryptoKey, token: string, context: string): Promise<SealedToken> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(context) },
    key,
    encoder.encode(token),
  );
  return { v: 1, iv: base64(iv), data: base64(new Uint8Array(data)) };
}

/** The token, or `unreadable` for another key, another context or changed bytes. */
export async function openToken(key: CryptoKey, sealed: SealedToken, context: string): Promise<OpenedToken> {
  const iv = fromBase64(sealed.iv);
  const data = fromBase64(sealed.data);
  if (iv === null || data === null || iv.length !== IV_BYTES) return { ok: false, reason: "unreadable" };
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(context) }, key, data);
  } catch (error) {
    // AES-GCM refuses a wrong key, context or ciphertext with one OperationError and says nothing more; anything else
    // is not a sealed token's failure and must surface.
    if (error instanceof Error && error.name === "OperationError") return { ok: false, reason: "unreadable" };
    throw error;
  }
  return { ok: true, token: decoder.decode(plain) };
}

/** The sealing context of one agent's bot token. */
export function tokenContext(agent: string, botId: string): string {
  return `telegram-bot-token|${agent}|${botId}`;
}

/** A sealed token as storage gave it back, or null for anything that is not one (a bad row is never trusted). */
export function readSealedToken(value: unknown): SealedToken | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  if (!Object.hasOwn(value, "v") || Reflect.get(value, "v") !== 1) return null;
  const iv = Object.hasOwn(value, "iv") ? Reflect.get(value, "iv") : undefined;
  const data = Object.hasOwn(value, "data") ? Reflect.get(value, "data") : undefined;
  return typeof iv === "string" && typeof data === "string" ? { v: 1, iv, data } : null;
}

/* Matches a non-empty run of hex digit pairs, either case. */
const HEX_PATTERN = /^(?:[0-9a-fA-F]{2})+$/;

/** The bytes of a hex string, or null when it is not whole bytes of hex. */
export function hexToBytes(text: string): Uint8Array<ArrayBuffer> | null {
  if (!HEX_PATTERN.test(text)) return null;
  const bytes = new Uint8Array(text.length / 2);
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = Number.parseInt(text.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

/** A fresh webhook secret_token: 43 base64url characters. */
export function randomSecret(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)));
}

/** SHA-256 of a secret in hex. Only the digest of a webhook secret is kept, never the secret. */
export async function secretDigest(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(secret));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/*
 * Matches a SHA-256 digest as secretDigest writes it: exactly 64 lower-case hex digits. A stored value in any other
 * form matches nothing.
 */
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Whether `presented` is the secret whose digest is `storedDigest`, in constant time: both sides are 32-byte digests,
 * so timingSafeEqual runs on equal lengths and the time tells nothing about the secret or how much of it matched.
 */
export async function secretMatches(presented: string, storedDigest: string): Promise<boolean> {
  if (!DIGEST_PATTERN.test(storedDigest)) return false;
  const presentedDigest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(presented)));
  const stored = new Uint8Array(32);
  for (let index = 0; index < 32; index += 1) stored[index] = Number.parseInt(storedDigest.slice(index * 2, index * 2 + 2), 16);
  return crypto.subtle.timingSafeEqual(presentedDigest, stored);
}

/** Equal strings in constant time, for the manager's derived secret (both sides are hashed first). */
export async function sameSecret(presented: string, expected: string): Promise<boolean> {
  return secretMatches(presented, await secretDigest(expected));
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/* Matches the = padding at the end of base64, which base64url leaves out. */
const PADDING_PATTERN = /=+$/;

function base64Url(bytes: Uint8Array): string {
  return base64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(PADDING_PATTERN, "");
}

/* Matches standard base64: groups of the 64 letters, digits, + and /, with at most two = of padding at the end. */
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

function fromBase64(text: string): Uint8Array<ArrayBuffer> | null {
  if (text.length % 4 !== 0 || !BASE64_PATTERN.test(text)) return null;
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
