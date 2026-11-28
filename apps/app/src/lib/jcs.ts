/**
 * JSON Canonicalization Scheme, RFC 8785: the one byte form of a JSON value that a signature covers.
 *
 * The persona API canonicalizes with services/api/agent/a2a/canonical.py, and a card signed there
 * is checked here, so both must give the same text:
 *   - no whitespace;
 *   - numbers as ECMAScript writes them (RFC 8785 §3.2.2.3), which is what JSON.stringify does for a
 *     finite number, -0 included ("0"); NaN and Infinity have no JSON form and are refused;
 *   - strings escaped as JSON.stringify escapes them (§3.2.2.2);
 *   - object members sorted by their names as UTF-16 code units (§3.2.3), which is how
 *     Array.prototype.sort compares strings. The API sorts by code point; the two orders differ only
 *     between names with characters beyond U+FFFF and names with U+E000 to U+FFFF, which no card uses.
 */

export type JsonValue = null | boolean | number | string | JsonValue[] | { [name: string]: JsonValue };

export function canonicalize(value: JsonValue): string {
  if (value === null || typeof value === "boolean") return String(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`JCS: ${value} has no JSON form`);
    return JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const members = Object.keys(value)
    .sort()
    .map((name) => `${JSON.stringify(name)}:${canonicalize(value[name])}`);
  return `{${members.join(",")}}`;
}
