/**
 * What the agent's remote browser may open and do (plan section 4.7). Pure, so the routes, the browser's request
 * filter and the tests all read the same rules. The hosts refused here are the computer's own list
 * (`refuseInEveryMode` in src/network.ts): the browser is a level 2 power like the computer's open mode, so it reaches
 * what open mode reaches and nothing more.
 */

import { refuseInEveryMode } from "./network";

/** Longer than any address a person shares; anything near this is a smuggled payload, not a page. */
export const MAX_URL_LENGTH = 2048;
/*
 * The longest address of a page the browser is on that is passed on. Redirects and sign-ins add to the address the
 * agent asked for, so it gets twice the room; a page can also write any path into its own address (history API), so a
 * longer one is a payload aimed at the agent's model, and the page is left.
 */
export const MAX_PAGE_URL_CHARS = MAX_URL_LENGTH * 2;
/*
 * How much of a page's text goes back in one answer: about 5,000 words, a long article. Cut in the page itself, so a
 * huge page never crosses the wire whole.
 */
export const MAX_TEXT_CHARS = 20_000;
export const MAX_TITLE_CHARS = 300;
/* Enough of a page's links, buttons and fields to act on; a page with more is read through its text. */
export const MAX_ELEMENTS = 60;
export const MAX_LABEL_CHARS = 80;
export const MAX_TARGET_CHARS = 500;
export const MAX_VALUE_CHARS = 2000;

/*
 * The live view's own host (developers.cloudflare.com/browser-run/features/live-view/: "Any browser can open it
 * through Cloudflare's hosted interface at live.browser.run"). The link is a bearer credential for the browser, so a
 * link to any other host is never passed on.
 */
export const LIVE_VIEW_HOST = "live.browser.run";

export const BROWSER_ACTIONS = ["click", "type", "select", "submit"] as const;
export type BrowserActionKind = (typeof BROWSER_ACTIONS)[number];

export interface BrowserAction {
  readonly action: BrowserActionKind;
  /** An element's ref from the last page answer (`e12`), or a selector. */
  readonly target: string;
  /** What to type or which option to pick; only `type` and `select` take one. */
  readonly value: string | null;
}

export type UrlCheck =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly error: "url_invalid" }
  | { readonly ok: false; readonly error: "url_refused"; readonly reason: string };

export type ActionCheck =
  | { readonly ok: true; readonly value: BrowserAction }
  | { readonly ok: false; readonly error: "action_invalid" | "target_invalid" | "value_invalid" }
  | { readonly ok: false; readonly error: "value_refused"; readonly reason: string };

// Matches any C0 control character, DEL or a space: none belongs in an address a person typed or copied.
const URL_FORBIDDEN_CHARS = /[\u0000- \u007f]/;

/*
 * Matches a WalletConnect pairing URI anywhere in a text: "wc:" then a topic of at least 16 hex digits, "@" and the
 * protocol version digit (wc:7f6e...a1@2?relay-protocol=irn&symKey=...). The BNB Chain rules forbid a wallet session on
 * our server (plan section 7), so the agent never types one into a page.
 */
const PAIRING_URI_PATTERN = /wc:[0-9a-f]{16,}@\d/i;

/* Matches an element ref as the page answer gives them: "e" then 1 to 4 digits, no leading zero. */
const ELEMENT_REF_PATTERN = /^e[1-9]\d{0,3}$/;

// Matches runs of three or more line breaks (with any spaces or tabs between them), so blank stretches read as one.
const BLANK_LINES_PATTERN = /(?:[ \t]*\n){3,}/g;

/*
 * Matches one UTF-16 surrogate without its partner: a high surrogate not followed by a low one, or a low surrogate not
 * preceded by a high one. No "u" flag, so the pattern sees code units. A page can put these in its title, text or labels
 * (and a cut in the page can split a pair); the API cannot store a string that holds one.
 */
const LONE_SURROGATE_PATTERN = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

// Every scheme here stays inside the browser: nothing it names leaves for a host.
const LOCAL_SCHEMES: ReadonlySet<string> = new Set(["data:", "blob:", "about:"]);

const NO_CREDENTIALS =
  "addresses with a user name or password in them are refused: the owner signs in themselves through the hand-off";

/**
 * An address the agent asked to open, or why not. Refused by the computer's every-mode rules (scheme, private and
 * reserved IP addresses written as numbers, IPv6 literals, our own zones, localhost, wallet hosts), and also when it
 * carries a user name or password: signing in is the owner's, through the hand-off. A name is never looked up here: one
 * that resolves to a private address is not caught, since the browser resolves it on Browser Run's network.
 */
export function checkOpenUrl(value: unknown): UrlCheck {
  if (typeof value !== "string" || value === "" || value.length > MAX_URL_LENGTH) return { ok: false, error: "url_invalid" };
  if (URL_FORBIDDEN_CHARS.test(value) || !URL.canParse(value)) return { ok: false, error: "url_invalid" };
  const url = new URL(value);
  const refused = refusalFor(url);
  return refused === null ? { ok: true, url: url.href } : { ok: false, error: "url_refused", reason: refused };
}

/**
 * Why the page the browser ended on may not be shown, or null when it may. The address the agent asked for was
 * checked already; this is the address after redirects and scripts, which the agent never chose.
 */
export function refusalForFinalUrl(href: string): string | null {
  if (href.length > MAX_PAGE_URL_CHARS) return `the page's address is longer than ${MAX_PAGE_URL_CHARS} characters`;
  if (!URL.canParse(href)) return "the page ended on an address that cannot be read";
  return refusalFor(new URL(href));
}

/**
 * Whether a WebSocket the page opened may stay open. Request interception sees HTTP only, so sockets are checked by
 * their own event; a socket to a host is refused wherever a page on that host would be (the wallet relay above all).
 */
export function refusalForWebSocket(href: string): string | null {
  if (!URL.canParse(href)) return "unparseable address";
  const url = new URL(href);
  if (url.protocol !== "ws:" && url.protocol !== "wss:") return "only ws and wss sockets are handled";
  // ws and wss are special schemes like http and https, so the scheme can be swapped in place and the host kept.
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  return refusalFor(url);
}

/**
 * Whether one request the page makes may leave the browser. Every request is checked, not only the first: a redirect
 * or a script can lead anywhere. Local schemes (data, blob, about) never reach a host.
 */
export function refusalForRequest(href: string): string | null {
  if (!URL.canParse(href)) return "unparseable address";
  const url = new URL(href);
  if (LOCAL_SCHEMES.has(url.protocol)) return null;
  return refusalFor(url);
}

function refusalFor(url: URL): string | null {
  if (url.username !== "" || url.password !== "") return NO_CREDENTIALS;
  const decision = refuseInEveryMode(url);
  return decision === null || decision.allowed ? null : decision.reason;
}

/** One action from a request body, checked field by field. `value` must be absent for click and submit. */
export function checkAction(action: unknown, target: unknown, value: unknown): ActionCheck {
  const kind = BROWSER_ACTIONS.find((known) => known === action);
  if (kind === undefined) return { ok: false, error: "action_invalid" };
  if (!isFieldText(target, MAX_TARGET_CHARS) || target.trim() === "") return { ok: false, error: "target_invalid" };
  const takesValue = kind === "type" || kind === "select";
  if (!takesValue) {
    return value === undefined || value === null
      ? { ok: true, value: { action: kind, target, value: null } }
      : { ok: false, error: "value_invalid" };
  }
  // An empty value is allowed for type: it clears the field.
  if (!isFieldText(value, MAX_VALUE_CHARS)) return { ok: false, error: "value_invalid" };
  if (PAIRING_URI_PATTERN.test(value)) {
    return { ok: false, error: "value_refused", reason: "wallet pairing codes are refused: no wallet session on our server" };
  }
  return { ok: true, value: { action: kind, target, value } };
}

function isFieldText(value: unknown, maxChars: number): value is string {
  return typeof value === "string" && value.length <= maxChars && !value.includes("\0");
}

/** The attribute the page answer marks each listed element with, so a ref can name it in the next action. */
export const REF_ATTRIBUTE = "data-playdeck-ref";

/** The selector for an action's target: a ref from the last page answer, or the target as the agent wrote it. */
export function selectorFor(target: string): string {
  return ELEMENT_REF_PATTERN.test(target) ? `[${REF_ATTRIBUTE}="${target}"]` : target;
}

export interface CutText {
  readonly text: string;
  readonly truncated: boolean;
}

/**
 * A page's text at most `maxChars` long, with long blank stretches folded. Always well-formed: a lone surrogate the
 * page wrote becomes U+FFFD, and the cut never splits a pair, since the API cannot store a string that holds one.
 */
export function cutText(raw: string, maxChars: number): CutText {
  const folded = raw.replace(BLANK_LINES_PATTERN, "\n\n").trim().replace(LONE_SURROGATE_PATTERN, "\uFFFD");
  if (folded.length <= maxChars) return { text: folded, truncated: false };
  let end = maxChars;
  const last = folded.charCodeAt(end - 1);
  // The text is well-formed, so a high surrogate at the end has lost its low half to the cut.
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: folded.slice(0, end), truncated: true };
}

/** One link, button or field the page answer lists. Its label is the page's own words, untrusted like its text. */
export interface PageElement {
  readonly ref: string;
  readonly tag: string;
  readonly type: string;
  readonly label: string;
}

/** What the page gave back when read. Everything in it comes from the page, so all of it is untrusted. */
export interface PageReading {
  readonly text: string;
  readonly truncated: boolean;
  readonly elements: readonly PageElement[];
}

function shortText(value: unknown, maxChars: number): string {
  return typeof value === "string" ? cutText(value, maxChars).text : "";
}

function readElement(value: unknown): PageElement | null {
  if (typeof value !== "object" || value === null) return null;
  const ref: unknown = Reflect.get(value, "ref");
  if (typeof ref !== "string" || !ELEMENT_REF_PATTERN.test(ref)) return null;
  return {
    ref,
    tag: shortText(Reflect.get(value, "tag"), 20),
    type: shortText(Reflect.get(value, "type"), 20),
    label: shortText(Reflect.get(value, "label"), MAX_LABEL_CHARS),
  };
}

/**
 * The page's answer to the reading script, checked. Code on the page can replace anything the script calls, so the
 * answer is read as hostile input: wrong shapes are dropped, and every string is cut again here.
 */
export function readPageAnswer(value: unknown): PageReading {
  if (typeof value !== "object" || value === null) return { text: "", truncated: false, elements: [] };
  const rawText: unknown = Reflect.get(value, "text");
  const cut = cutText(typeof rawText === "string" ? rawText : "", MAX_TEXT_CHARS);
  const rawElements: unknown = Reflect.get(value, "elements");
  const elements: PageElement[] = [];
  if (Array.isArray(rawElements)) {
    for (const item of rawElements.slice(0, MAX_ELEMENTS)) {
      const element = readElement(item);
      if (element !== null) elements.push(element);
    }
  }
  // The script cuts at one character past the limit, so a page exactly at the limit is not called cut.
  return { text: cut.text, truncated: cut.truncated, elements };
}

/*
 * In-page helper: an element's visible text without what is typed into the page's editors (contenteditable, as rich
 * text boxes and message composers are). Field values never show in innerText; an editor's content does, and after a
 * hand-off it can be the owner's unsent words. An element with no editor inside is read whole with innerText; one with
 * an editor is read child by child, around it. A hidden element gives nothing: innerText of an element that is not
 * rendered is its raw text, scripts included. Editors inside a shadow root are not found by querySelector, so their
 * text is still read; the owner is told to clear anything private before handing the page back.
 */
const OUTSIDE_EDITORS_FUNCTION = `const outsideEditors = (element) => {
    if (element.isContentEditable) return "";
    if (typeof element.checkVisibility === "function" && !element.checkVisibility()) return "";
    if (!element.querySelector("[contenteditable]")) return String(element.innerText || "");
    const parts = [];
    for (const node of element.childNodes) {
      const part = node.nodeType === 3 ? String(node.textContent || "").trim() : node.nodeType === 1 ? outsideEditors(node) : "";
      if (part !== "") parts.push(part);
    }
    return parts.join("\\n");
  };`;

/**
 * Reads the page in the page: its visible text cut to `maxChars + 1` (so a cut can be told), and its visible links,
 * buttons and fields, each marked with a ref. Old refs are cleared first, so a ref always names an element of the
 * latest reading. Field values and editors' content are never read: after a hand-off they can hold what the owner
 * typed.
 */
export function pageReadingScript(maxChars: number): string {
  return `(() => {
  const limit = ${maxChars + 1};
  const attribute = ${JSON.stringify(REF_ATTRIBUTE)};
  ${OUTSIDE_EDITORS_FUNCTION}
  for (const old of document.querySelectorAll("[" + attribute + "]")) old.removeAttribute(attribute);
  const text = document.body ? outsideEditors(document.body).slice(0, limit) : "";
  const wanted = 'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="link"], [contenteditable="true"]';
  const elements = [];
  for (const element of document.querySelectorAll(wanted)) {
    if (elements.length >= ${MAX_ELEMENTS}) break;
    const box = element.getBoundingClientRect();
    if (box.width === 0 && box.height === 0) continue;
    const ref = "e" + (elements.length + 1);
    element.setAttribute(attribute, ref);
    const tag = element.tagName.toLowerCase();
    const named = element.getAttribute("aria-label") || element.getAttribute("placeholder") || element.getAttribute("title") || element.getAttribute("name") || "";
    const shown = tag === "input" || tag === "select" || tag === "textarea" ? "" : outsideEditors(element);
    elements.push({ ref, tag, type: element.getAttribute("type") || "", label: (named || shown).trim().slice(0, ${MAX_LABEL_CHARS}) });
  }
  return { text, elements };
})()`;
}

/** The element an action names, read before the agent acts on it. Tag, type and label are the page's own words. */
export interface TargetInfo {
  readonly found: boolean;
  /** A password box, or a field the page marks for a password or a one-time code. */
  readonly isSignIn: boolean;
  readonly tag: string;
  readonly type: string;
  readonly label: string;
}

/*
 * Reads the target with the page's own selector engine: whether it is there, what it is, and whether it is a sign-in
 * field. Sign-in fields are the owner's to fill through the hand-off (plan 4.7), never the agent's. A selector the page
 * cannot parse reads as not found, so the agent falls back to a ref.
 */
export function targetScript(selector: string): string {
  return `((selector) => {
  ${OUTSIDE_EDITORS_FUNCTION}
  let element = null;
  try { element = document.querySelector(selector); } catch (error) { return { found: false, isSignIn: false }; }
  if (!element) return { found: false, isSignIn: false };
  const tag = element.tagName.toLowerCase();
  const type = String(element.getAttribute("type") || "").toLowerCase();
  const autocomplete = String(element.getAttribute("autocomplete") || "").toLowerCase();
  const isSignIn = type === "password" || autocomplete.includes("password") || autocomplete.includes("one-time-code");
  const named = element.getAttribute("aria-label") || element.getAttribute("placeholder") || element.getAttribute("title") || element.getAttribute("name") || "";
  const shown = tag === "input" || tag === "select" || tag === "textarea" ? "" : outsideEditors(element);
  return { found: true, isSignIn, tag, type, label: (named || shown).trim().slice(0, ${MAX_LABEL_CHARS}) };
})(${JSON.stringify(selector)})`;
}

/**
 * The target an approval was given for, as its preview showed it. A ref names whatever element the latest reading
 * marked, and a selector whatever matches now, so the approved step is done only on an element that still reads the
 * same; checked with `isSameTarget`.
 */
export interface ExpectedTarget {
  readonly tag: string;
  readonly type: string;
  readonly label: string;
}

/** An expected target from a request body: null when absent, undefined when malformed. */
export function readExpectedTarget(value: unknown): ExpectedTarget | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return undefined;
  const tag: unknown = Reflect.get(value, "tag");
  const type: unknown = Reflect.get(value, "type");
  const label: unknown = Reflect.get(value, "label");
  // Bounded only: these are the page's own words as the preview gave them back, NUL and all.
  if (!isBoundedText(tag, 20) || !isBoundedText(type, 20) || !isBoundedText(label, MAX_LABEL_CHARS)) return undefined;
  return { tag, type, label };
}

function isBoundedText(value: unknown, maxChars: number): value is string {
  return typeof value === "string" && value.length <= maxChars;
}

export function isSameTarget(found: TargetInfo, expected: ExpectedTarget): boolean {
  return found.found && found.tag === expected.tag && found.type === expected.type && found.label === expected.label;
}

/* A reading's id is a UUID; a little room is left so the bound is not tied to one form. */
export const MAX_READING_ID_CHARS = 64;

export function readTarget(value: unknown): TargetInfo {
  if (typeof value !== "object" || value === null) return { found: false, isSignIn: false, tag: "", type: "", label: "" };
  return {
    found: Reflect.get(value, "found") === true,
    // Anything but a plain false counts as a sign-in field: a page that answers oddly gets the cautious reading.
    isSignIn: Reflect.get(value, "isSignIn") !== false,
    tag: shortText(Reflect.get(value, "tag"), 20),
    type: shortText(Reflect.get(value, "type"), 20),
    label: shortText(Reflect.get(value, "label"), MAX_LABEL_CHARS),
  };
}

/* Submits the form the target is, or is in. requestSubmit runs the page's own checks and handlers, as a person's
 * submit would. */
export function submitScript(selector: string): string {
  return `((selector) => {
  let element = null;
  try { element = document.querySelector(selector); } catch (error) { return "missing"; }
  if (!element) return "missing";
  const form = element.tagName === "FORM" ? element : (element.form || element.closest("form"));
  if (!form) return "no_form";
  if (typeof form.requestSubmit === "function") form.requestSubmit(); else form.submit();
  return "submitted";
})(${JSON.stringify(selector)})`;
}

/** A live-view link as the browser gave it, or null when it is not one this service passes on. */
export function checkLiveViewUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 8192 || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === "https:" && url.hostname === LIVE_VIEW_HOST && url.username === "" && url.password === ""
    ? url.href
    : null;
}
