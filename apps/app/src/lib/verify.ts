/**
 * The public Verify page: our server's checks of a persona's proofs, and the one the visitor's own
 * browser runs on the Agent Card's signature, so that result does not rest on trusting us.
 *
 * Server side: services/api/api/public_verify.py. The card signature format: services/api/agent/a2a/card_signature.py
 * (A2A v1.0 §8.4: a JWS whose payload is the JCS form of the card's v1.0 fields, signed with Ed25519).
 */
import { apiFailure, reach } from "./api";
import { canonicalize, type JsonValue } from "./jcs";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

export type CheckId = "vault" | "receipts" | "owner" | "card" | "registration";
export type CheckStatus = "pass" | "fail" | "unavailable";

export interface CheckLink {
  label: string;
  /** Starts with "/" when it is on the persona API. */
  url: string;
}

export interface VerifyCheck {
  id: CheckId;
  name: string;
  status: CheckStatus;
  /** One line a person can read. */
  evidence: string;
  details: Record<string, unknown>;
  link: CheckLink | null;
  checked_by: "server";
}

export interface Verification {
  user_id: string;
  checked_at: string;
  network: string;
  /** Where the persona publishes its Agent Card. The browser check fetches it from here. */
  card_url: string;
  checks: VerifyCheck[];
}

export async function fetchVerification(userId: string): Promise<Verification> {
  const res = await reach(`${API}/api/public/verify/${encodeURIComponent(userId)}`, { cache: "no-store" });
  if (!res.ok) throw await apiFailure(res);
  return (await res.json()) as Verification;
}

export function linkHref(link: CheckLink): string {
  return link.url.startsWith("/") ? `${API}${link.url}` : link.url;
}

// ── The card's signature, checked in the browser ─────────────────────

export type BrowserCardCheck =
  | { outcome: "verified"; key: string; cardFrom: string; keyFrom: string }
  | { outcome: "invalid"; reason: string; cardFrom: string }
  /** The browser has no Ed25519 in WebCrypto. */
  | { outcome: "unsupported" }
  /** The card or its key could not be fetched, so nothing was checked. */
  | { outcome: "unreachable"; reason: string };

/**
 * Fetch the card and the persona's published key, and check the card's A2A v1.0 signature with
 * WebCrypto. Never throws: every way it can end is one of the outcomes.
 */
export async function checkCardInBrowser(cardUrl: string, userId: string): Promise<BrowserCardCheck> {
  if (!(await browserHasEd25519())) return { outcome: "unsupported" };

  const fetchedCard = await fetchFirstJson([cardUrl, apiWellKnown(userId, "agent-card.json")]);
  if (!fetchedCard.ok) return { outcome: "unreachable", reason: `The card could not be fetched: ${fetchedCard.reason}` };
  const card = fetchedCard.body;
  if (!isObject(card) || !Array.isArray(card.signatures)) {
    return { outcome: "invalid", reason: "The card carries no signatures.", cardFrom: fetchedCard.from };
  }

  const signatures = card.signatures.flatMap((entry) => {
    const parsed = readSignature(entry);
    return parsed ? [parsed] : [];
  });
  if (signatures.length === 0) {
    return { outcome: "invalid", reason: "The card has no A2A v1.0 signature.", cardFrom: fetchedCard.from };
  }

  // The key is taken from the persona's own address, beside the card. A signature that names a key
  // published anywhere else could have been made by whoever controls that other address.
  const jwksUrl = cardUrl.replace(/agent-card\.json$/, "jwks.json");
  if (signatures.some((signature) => signature.jku !== undefined && signature.jku !== jwksUrl)) {
    return { outcome: "invalid", reason: "The signature names a key published at another address.", cardFrom: fetchedCard.from };
  }
  const fetchedKeys = await fetchFirstJson([jwksUrl, apiWellKnown(userId, "jwks.json")]);
  if (!fetchedKeys.ok) return { outcome: "unreachable", reason: `The replica's key could not be fetched: ${fetchedKeys.reason}` };

  const payload = base64url(utf8(canonicalize(signingView(card))));
  for (const signature of signatures) {
    const jwk = publishedKey(fetchedKeys.body, signature.kid);
    if (!jwk) continue;
    if (await signatureHolds(jwk, `${signature.protected}.${payload}`, signature.value)) {
      return { outcome: "verified", key: signature.kid, cardFrom: fetchedCard.from, keyFrom: fetchedKeys.from };
    }
  }
  return {
    outcome: "invalid",
    reason: "The signature does not match the card's contents and the replica's published key.",
    cardFrom: fetchedCard.from,
  };
}

/** The host part of an address, for saying where something came from. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch (error) {
    console.info("verify: not an absolute address", url, error);
    return url;
  }
}

function apiWellKnown(userId: string, file: string): string {
  return `${API}/api/persona/${encodeURIComponent(userId)}/.well-known/${file}`;
}

type Fetched = { ok: true; body: JsonValue; from: string } | { ok: false; reason: string };

/**
 * The first of `urls` that answers with JSON. The persona's public address comes first; the
 * persona API serves the same documents and lets this page read them, for when the public address
 * does not allow a browser to.
 */
async function fetchFirstJson(urls: string[]): Promise<Fetched> {
  const reasons: string[] = [];
  for (const url of urls) {
    try {
      const res = await fetch(url, { cache: "no-store" });
      if (!res.ok) {
        reasons.push(`${hostOf(url)} answered ${res.status}`);
        continue;
      }
      return { ok: true, body: (await res.json()) as JsonValue, from: hostOf(url) };
    } catch (error) {
      // A TypeError is a request the browser would not make or could not complete (CORS, offline);
      // a SyntaxError is an answer that is not JSON. Either way the next address is tried.
      console.info("verify: could not read", url, error);
      reasons.push(`${hostOf(url)} could not be read`);
    }
  }
  return { ok: false, reason: reasons.join("; ") };
}

interface ParsedSignature {
  protected: string;
  value: string;
  kid: string;
  jku?: string;
}

/** A signature this check can verify, or null. Mirrors `_verifies` in card_signature.py. */
function readSignature(entry: JsonValue): ParsedSignature | null {
  if (!isObject(entry) || typeof entry.protected !== "string" || typeof entry.signature !== "string") return null;
  let header: JsonValue;
  try {
    header = JSON.parse(new TextDecoder().decode(fromBase64url(entry.protected))) as JsonValue;
  } catch (error) {
    console.info("verify: a signature's header is not JSON", error);
    return null;
  }
  // Only EdDSA: taking the algorithm from the header would let a forged card name a weaker one.
  // `crit` names extensions this check does not implement, and RFC 7515 §4.1.11 says to refuse those.
  if (!isObject(header) || header.alg !== "EdDSA" || "crit" in header || typeof header.kid !== "string") return null;
  return {
    protected: entry.protected,
    value: entry.signature,
    kid: header.kid,
    jku: typeof header.jku === "string" ? header.jku : undefined,
  };
}

function publishedKey(jwks: JsonValue, kid: string): JsonWebKey | null {
  if (!isObject(jwks) || !Array.isArray(jwks.keys)) return null;
  for (const key of jwks.keys) {
    if (isObject(key) && key.kid === kid && key.kty === "OKP" && key.crv === "Ed25519" && typeof key.x === "string") {
      return { kty: "OKP", crv: "Ed25519", x: key.x };
    }
  }
  return null;
}

async function signatureHolds(jwk: JsonWebKey, signingInput: string, signature: string): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, key, fromBase64url(signature), ascii(signingInput));
  } catch (error) {
    // A malformed key or signature is a signature that does not hold, not a fault of the page.
    console.info("verify: the signature could not be checked", error);
    return false;
  }
}

// RFC 8032 §7.1, test 1: a valid Ed25519 public key, used only to ask the browser whether it can read one.
const PROBE_KEY: JsonWebKey = { kty: "OKP", crv: "Ed25519", x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo" };

async function browserHasEd25519(): Promise<boolean> {
  if (typeof crypto === "undefined" || !crypto.subtle) return false;
  try {
    await crypto.subtle.importKey("jwk", PROBE_KEY, { name: "Ed25519" }, false, ["verify"]);
    return true;
  } catch (error) {
    console.info("verify: this browser has no Ed25519 in WebCrypto", error);
    return false;
  }
}

// ── The part of a card the A2A v1.0 signature covers ─────────────────
// A port of signing_view() in card_signature.py, field for field; change both together. Each AgentCard
// field is read as spec/a2a.proto declares it: "str"/"strs"/"json" are copied as they are, "bool" is a
// plain proto3 bool whose false a v1.0 reader drops, "bool?" is `optional`, so an explicit false stays.

type FieldSpec = "str" | "strs" | "json" | "bool" | "bool?" | FieldSpec[] | { [name: string]: FieldSpec };

const INTERFACE: FieldSpec = { url: "str", protocolBinding: "str", tenant: "str", protocolVersion: "str" };
const PROVIDER: FieldSpec = { url: "str", organization: "str" };
const EXTENSION: FieldSpec = { uri: "str", description: "str", required: "bool", params: "json" };
const CAPABILITIES: FieldSpec = {
  streaming: "bool?",
  pushNotifications: "bool?",
  extensions: [EXTENSION],
  extendedAgentCard: "bool?",
};
const SKILL: FieldSpec = {
  id: "str",
  name: "str",
  description: "str",
  tags: "strs",
  examples: "strs",
  inputModes: "strs",
  outputModes: "strs",
  securityRequirements: "json",
};
const CARD: FieldSpec = {
  name: "str",
  description: "str",
  supportedInterfaces: [INTERFACE],
  provider: PROVIDER,
  version: "str",
  documentationUrl: "str",
  capabilities: CAPABILITIES,
  securitySchemes: "json",
  securityRequirements: "json",
  defaultInputModes: "strs",
  defaultOutputModes: "strs",
  skills: [SKILL],
  iconUrl: "str",
};

export function signingView(card: JsonValue): JsonValue {
  const projected = project(card, CARD);
  if (isObject(projected) && "securitySchemes" in projected) {
    projected.securitySchemes = securitySchemesAsRead(projected.securitySchemes);
  }
  return withoutEmpty(projected) ?? {};
}

// A scheme written in the v0.3 shape names its kind in `type`; a v1.0 reader holds it as the matching member of the
// SecurityScheme oneof (§4.5.1) and keeps only that member's fields. The server signs the card so
// (services/api/agent/a2a/card_signature.py, _LEGACY_SCHEMES); a browser that did not would never match its signature.
const LEGACY_SCHEMES: { [type: string]: [string, string[] | null] } = {
  apiKey: ["apiKeySecurityScheme", ["description", "location", "name"]],
  http: ["httpAuthSecurityScheme", ["description", "scheme", "bearerFormat"]],
  oauth2: ["oauth2SecurityScheme", null],
  openIdConnect: ["openIdConnectSecurityScheme", null],
  mutualTLS: ["mtlsSecurityScheme", null],
};

function securitySchemesAsRead(schemes: JsonValue): JsonValue {
  if (!isObject(schemes)) return schemes;
  const read: { [name: string]: JsonValue } = {};
  for (const [name, scheme] of Object.entries(schemes)) {
    const mapped = isObject(scheme) && typeof scheme.type === "string" ? LEGACY_SCHEMES[scheme.type] : undefined;
    if (!isObject(scheme) || mapped === undefined) {
      read[name] = scheme;
      continue;
    }
    const [member, fields] = mapped;
    const inner: { [field: string]: JsonValue } = {};
    for (const [field, value] of Object.entries(scheme)) {
      if (field !== "type") inner[field] = value;
    }
    if (member === "apiKeySecurityScheme" && "in" in inner) {
      inner.location = inner.in;
      delete inner.in;
    }
    const kept: { [field: string]: JsonValue } = {};
    for (const field of fields ?? Object.keys(inner)) {
      if (field in inner) kept[field] = inner[field];
    }
    read[name] = { [member]: kept };
  }
  return read;
}

function project(value: JsonValue, spec: FieldSpec): JsonValue {
  if (Array.isArray(spec)) {
    return Array.isArray(value) ? value.map((item) => project(item, spec[0])) : null;
  }
  if (typeof spec === "object") {
    if (!isObject(value)) return null;
    const projected: { [name: string]: JsonValue } = {};
    for (const [name, field] of Object.entries(spec)) {
      if (Object.prototype.hasOwnProperty.call(value, name)) projected[name] = project(value[name], field);
    }
    return projected;
  }
  if (spec === "bool") return value === true ? true : null;
  if (spec === "bool?") return typeof value === "boolean" ? value : null;
  return value;
}

/** Null, "", [] and {} are dropped at every depth: a v1.0 reader holds no difference between empty and absent. */
function withoutEmpty(value: JsonValue): JsonValue | undefined {
  if (Array.isArray(value)) {
    const kept = value.map(withoutEmpty).filter((item): item is JsonValue => item !== undefined);
    return kept.length > 0 ? kept : undefined;
  }
  if (isObject(value)) {
    const kept: { [name: string]: JsonValue } = {};
    for (const [name, item] of Object.entries(value)) {
      const inner = withoutEmpty(item);
      if (inner !== undefined) kept[name] = inner;
    }
    return Object.keys(kept).length > 0 ? kept : undefined;
  }
  if (value === null || value === "") return undefined;
  return value;
}

function isObject(value: JsonValue | undefined): value is { [name: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ── Bytes ────────────────────────────────────────────────────────────

function utf8(text: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(text);
}

function ascii(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(text, (character) => character.charCodeAt(0));
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
}
