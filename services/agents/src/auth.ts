/**
 * Service keys between the API and the body. The API calls `/internal/*` with `Authorization: Bearer <key>`, the same
 * header shape the API's own guards read (services/api/api/guards.py, `_bearer`).
 */

/*
 * A key shorter than this is ignored. 32 characters is the shortest output of the usual generators
 * (`openssl rand -hex 16`); anything shorter is a typo or a test value that must never guard a hosted body.
 */
const MIN_KEY_LENGTH = 32;

export interface BodyKeys {
  readonly keys: readonly string[];
  readonly ignored: number;
}

/**
 * BODY_KEYS is comma-separated so a new key can be added before the old one is removed, and keys rotate without a
 * moment in which the API is refused.
 */
export function parseBodyKeys(raw: string | undefined): BodyKeys {
  const entries = (raw ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const keys = entries.filter((entry) => entry.length >= MIN_KEY_LENGTH);
  return { keys, ignored: entries.length - keys.length };
}

/** The token of an `Authorization: Bearer <token>` header; the scheme is case-insensitive, as in the API. */
export function bearerToken(header: string | null): string | null {
  if (header === null) return null;
  const separator = header.indexOf(" ");
  if (separator <= 0) return null;
  if (header.slice(0, separator).toLowerCase() !== "bearer") return null;
  const token = header.slice(separator + 1).trim();
  return token.length > 0 ? token : null;
}

const encoder = new TextEncoder();

async function digest(value: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", encoder.encode(value));
}

/**
 * True when `presented` equals one of `keys`, in constant time. Both sides are hashed first so the comparison runs on
 * equal lengths (timingSafeEqual needs that) and reveals nothing about a key's length, and every key is compared
 * without stopping at the first match, so the time does not tell which key, or how many, exist.
 */
export async function matchesAnyKey(presented: string, keys: readonly string[]): Promise<boolean> {
  const presentedDigest = await digest(presented);
  let matched = false;
  for (const key of keys) {
    const keyDigest = await digest(key);
    if (crypto.subtle.timingSafeEqual(presentedDigest, keyDigest)) matched = true;
  }
  return matched;
}
