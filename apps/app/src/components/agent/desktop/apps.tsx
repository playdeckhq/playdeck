"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  Blocks,
  ChevronLeft,
  ChevronRight,
  ChevronsUpDown,
  CircleSlash,
  Clock,
  Compass,
  File,
  Folder,
  Hand,
  HardDrive,
  Hourglass,
  Inbox,
  Link2,
  LoaderCircle,
  Lock,
  RotateCw,
  Send,
  X,
  type IconComponent,
} from "@/components/ui/icons";

import { messageOf } from "@/lib/concordium";
import { getHandoff, isLiveViewLink } from "@/lib/agent-browser";
import { getMailbox, type AgentMail } from "@/lib/agent-mail";
import { OUTCOME_WORDS, getSchedules, isOutcome, momentWords, whenWords, type Schedule, type ScheduleOutcome } from "@/lib/agent-schedules";
import { STATUS_WORDS, getBrowserShot, getWorkflows, triggerWords, zoneDay, type Workflow, type WorkflowStatus } from "@/lib/agent-workflows";
import { getReceipts, type OwnReceipt, type Receipt } from "@/lib/receipts";
import { sizeWords, type BrowserView, type FileRow, type FilesView, type MailDraft } from "@/lib/agent-desktop";

import { WindowToolbar } from "./window-toolbar";

// ── Loading something when a window opens ───────────────────────────

interface Loaded<T> {
  data: T | null;
  error: string | null;
}

/** Calls `load` once when the window opens and again whenever `turn` changes. A null `load` asks nothing. */
function useLoaded<T>(load: (() => Promise<T>) | null, turn: number, what: string): Loaded<T> {
  const [state, setState] = useState<Loaded<T>>({ data: null, error: null });
  const loader = useRef(load);
  useEffect(() => {
    loader.current = load;
  });
  const asks = load !== null;
  useEffect(() => {
    if (!asks) return;
    let cancelled = false;
    loader
      .current?.()
      .then((data) => {
        if (!cancelled) setState({ data, error: null });
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        console.error(`Loading ${what} failed`, cause);
        setState((held) => ({ data: held.data, error: messageOf(cause) }));
      });
    return () => {
      cancelled = true;
    };
  }, [asks, turn, what]);
  return state;
}

// ── What every window is built from ─────────────────────────────────

type Tone = "plain" | "good" | "warn" | "bad";

function Quiet({ children }: { children: ReactNode }) {
  return <p className="dka-quiet">{children}</p>;
}

function Spinner({ size = 14 }: { size?: number }) {
  return <LoaderCircle className="dka-spin" size={size} aria-hidden />;
}

function Dot({ tone }: { tone: Tone }) {
  return <span className="dka-dot" data-tone={tone} aria-hidden="true" />;
}

function Banner({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <p className="dka-banner" data-tone={tone} role={tone === "bad" ? "alert" : undefined}>
      <Dot tone={tone} />
      <span>{children}</span>
    </p>
  );
}

function countWords(count: number, one: string): string {
  return `${count} ${count === 1 ? one : `${one}s`}`;
}

interface ToolButtonProps {
  label: string;
  /** Shown on hover when it says more than the label. */
  title?: string;
  /**
   * Off, the button stays where the keyboard can reach it and only stops answering. A button that turned `disabled`
   * while it had the focus (Back at the first folder) would drop the keyboard's place in the window.
   */
  off?: boolean;
  /** Takes the free room of the bar on its left, so it sits at the bar's right end. */
  pushed?: boolean;
  onPress?: () => void;
  children: ReactNode;
}

/** An icon button in a window's bar. */
function ToolButton({ label, title, off = false, pushed = false, onPress, children }: ToolButtonProps) {
  return (
    <button
      type="button"
      className={pushed ? "dka-tb-btn dka-tb-push dk-nodrag" : "dka-tb-btn dk-nodrag"}
      aria-label={label}
      title={title ?? label}
      aria-disabled={off}
      onClick={off ? undefined : onPress}
    >
      {children}
    </button>
  );
}

interface SideRowProps {
  icon: IconComponent;
  label: string;
  count?: number;
  isCurrent: boolean;
  off?: boolean;
  onPress: () => void;
}

/** One row of a window's sidebar: a place in Files, a mailbox in Mail. */
function SideRow({ icon: Icon, label, count = 0, isCurrent, off = false, onPress }: SideRowProps) {
  return (
    <button
      type="button"
      className="dka-side-row"
      title={label}
      aria-current={isCurrent ? "true" : undefined}
      aria-disabled={off}
      onClick={off ? undefined : onPress}
    >
      <Icon size={16} aria-hidden />
      <span className="dka-side-name">{label}</span>
      {count > 0 && <span className="dka-side-count">{count}</span>}
    </button>
  );
}

// ── Files ───────────────────────────────────────────────────────────

const WORKSPACE = "/workspace";
// A window left open through a long job would otherwise keep every folder it ever showed.
const MAX_TRAIL = 50;

const FILE_ICON = { folder: Folder, file: File, link: Link2 } as const;

// A Map, not an object: a file's extension is the computer's text, and "constructor" is a key of every object.
const KIND_BY_EXTENSION: ReadonlyMap<string, string> = new Map([
  ["md", "Markdown document"],
  ["txt", "Plain text"],
  ["py", "Python script"],
  ["json", "JSON"],
  ["sh", "Shell script"],
]);

function kindWords(row: FileRow): string {
  if (row.kind === "folder") return "Folder";
  if (row.kind === "link") return "Alias";
  const dot = row.name.lastIndexOf(".");
  // A dot at the very start marks a hidden file, not an extension.
  const extension = dot > 0 ? row.name.slice(dot + 1).toLowerCase() : "";
  return KIND_BY_EXTENSION.get(extension) ?? "Document";
}

/** A folder's path with no slash at its end, so two spellings of one folder compare equal. The root stays "/". */
function folderPath(path: string): string {
  // Matches the slashes a path ends with.
  const bare = path.replace(/\/+$/, "");
  return bare === "" && path !== "" ? "/" : bare;
}

function childPath(folder: string, child: string): string {
  const base = folderPath(folder);
  return base === "/" ? `/${child}` : `${base}/${child}`;
}

function nameOfPath(path: string): string {
  const bare = folderPath(path);
  return bare === "/" ? "/" : bare.slice(bare.lastIndexOf("/") + 1);
}

function crumbsOf(path: string): { name: string; path: string }[] {
  const bare = folderPath(path);
  const start = bare.startsWith("/") ? "/" : "";
  const parts = bare.split("/").filter((part) => part !== "");
  if (parts.length === 0) return [{ name: "/", path: "/" }];
  return parts.map((name, index) => ({ name, path: `${start}${parts.slice(0, index + 1).join("/")}` }));
}

/** Hidden folders are listed in the window, and left out of its sidebar, as a file window does. */
function isPlace(row: FileRow): boolean {
  return row.kind === "folder" && !row.name.startsWith(".");
}

/** The folders this window has shown, in order, and which of them is on screen. */
interface Trail {
  folders: string[];
  at: number;
  /**
   * Set by Back (-1) and Forward (1) until the folder they asked for is shown. Without it a step back could not be
   * told from the agent opening that same folder, which is a new step and ends the way forward.
   */
  going: -1 | 0 | 1;
}

function movedTo(trail: Trail, folder: string): Trail {
  const to = trail.at + trail.going;
  if (trail.going !== 0 && trail.folders[to] === folder) return { folders: trail.folders, at: to, going: 0 };
  const folders = [...trail.folders.slice(0, trail.at + 1), folder].slice(-MAX_TRAIL);
  return { folders, at: folders.length - 1, going: 0 };
}

interface FilesProps {
  name: string;
  files: FilesView;
  /** Null while the desktop shows a recording: nothing can be opened in one. */
  onOpenFolder: ((path: string) => void) | null;
  onOpenFile: ((path: string) => void) | null;
  /** A turn of the agent is running. Its computer does one thing at a time, so nothing is opened meanwhile. */
  busy: boolean;
}

export function FilesApp({ name, files, onOpenFolder, onOpenFile, busy }: FilesProps) {
  const shown = folderPath(files.path);
  const [trail, setTrail] = useState<Trail>(() => ({ folders: [shown], at: 0, going: 0 }));
  const [places, setPlaces] = useState<string[]>([]);
  const [picked, setPicked] = useState<{ folder: string; name: string } | null>(null);
  // Compared by identity: the desktop makes a new `opened` for every file it opens, the same file again included.
  const [putAway, setPutAway] = useState<FilesView["opened"]>(null);
  const list = useRef<HTMLUListElement>(null);
  // Set when a folder is opened from the keyboard: its rows replace the row that had the focus.
  const refocus = useRef(false);

  // The trail and the places are what earlier renders showed. They are brought up to date here, while rendering,
  // and not in an effect, which would first paint the new folder under the old toolbar and sidebar.
  if (trail.folders[trail.at] !== shown) setTrail(movedTo(trail, shown));
  if (shown === WORKSPACE && files.state === "listed") {
    const found = files.rows.filter(isPlace).map((row) => row.name);
    // A name never holds a slash, so two lists that join to the same text are the same list.
    if (found.join("/") !== places.join("/")) setPlaces(found);
  }

  const canOpen = onOpenFolder !== null && !busy;
  const openFolder = (path: string) => {
    if (!busy) onOpenFolder?.(path);
  };
  const go = (step: -1 | 1) => {
    const to = trail.at + step;
    if (!canOpen || to < 0 || to >= trail.folders.length) return;
    setTrail({ ...trail, going: step });
    openFolder(trail.folders[to]);
  };
  const open = (row: FileRow) => {
    if (busy) return;
    const path = childPath(shown, row.name);
    if (row.kind === "folder") onOpenFolder?.(path);
    else onOpenFile?.(path);
  };

  // While a folder is opening or could not be opened, the rows still held are another folder's.
  const rows = files.state === "listed" ? files.rows : [];
  const isUnread = files.state === "listed" && rows.length === 0 && files.raw.trim() !== "";
  const selected = picked !== null && picked.folder === shown && rows.some((row) => row.name === picked.name) ? picked.name : null;
  // One row is in the tab order; the arrow keys move between rows.
  const tabStop = selected ?? (rows.length > 0 ? rows[0].name : null);
  const preview = files.opened !== null && files.opened !== putAway ? files.opened : null;

  // The keyboard's place goes back into the list once the folder opened from it is listed, so the arrow keys carry
  // on. Only when nothing else took the focus meanwhile: the owner may have started typing in another window.
  useEffect(() => {
    if (!refocus.current || files.state === "loading") return;
    refocus.current = false;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    list.current?.querySelector<HTMLButtonElement>('button[tabindex="0"]')?.focus();
  }, [files.state, files.rows]);

  const onRowKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === "Enter") {
      // Enter opens. Left alone it would press the button, which only selects.
      event.preventDefault();
      setPicked({ folder: shown, name: rows[index].name });
      refocus.current = !busy && onOpenFolder !== null && rows[index].kind === "folder";
      open(rows[index]);
      return;
    }
    const to = index + (event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0);
    if (to === index || to < 0 || to >= rows.length) return;
    event.preventDefault();
    setPicked({ folder: shown, name: rows[to].name });
    list.current?.querySelectorAll<HTMLButtonElement>("button")[to]?.focus();
  };

  return (
    <div className="dka-files" data-busy={busy ? "yes" : "no"}>
      <WindowToolbar>
        <ToolButton label="Back" off={!canOpen || trail.at === 0} onPress={() => go(-1)}>
          <ChevronLeft size={16} aria-hidden />
        </ToolButton>
        <ToolButton label="Forward" off={!canOpen || trail.at >= trail.folders.length - 1} onPress={() => go(1)}>
          <ChevronRight size={16} aria-hidden />
        </ToolButton>
        <span className="dka-tb-title">{nameOfPath(shown)}</span>
        <ToolButton label="List this folder again" pushed off={!canOpen} onPress={() => openFolder(shown)}>
          <RotateCw size={16} aria-hidden />
        </ToolButton>
      </WindowToolbar>

      <nav className="dka-side" aria-label="Places">
        <p className="dka-side-head">Places</p>
        <SideRow
          icon={HardDrive}
          label="workspace"
          isCurrent={shown === WORKSPACE && files.state !== "idle"}
          off={!canOpen}
          onPress={() => openFolder(WORKSPACE)}
        />
        {places.map((place) => {
          const path = childPath(WORKSPACE, place);
          return <SideRow key={place} icon={Folder} label={place} isCurrent={shown === path} off={!canOpen} onPress={() => openFolder(path)} />;
        })}
      </nav>

      <div className="dka-files-main">
        <div className="dka-files-split">
          <div className="dka-files-list">
            {files.note && files.state !== "failed" && <Banner tone="bad">{files.note}</Banner>}
            {files.state === "idle" && (
              <div className="dka-center">
                <Quiet>{name} has not opened a folder yet.</Quiet>
                {onOpenFolder !== null && (
                  <button type="button" className="dka-push dka-push--default" disabled={busy} onClick={() => openFolder(WORKSPACE)}>
                    Open workspace
                  </button>
                )}
              </div>
            )}
            {files.state === "loading" && (
              <div className="dka-center">
                <p className="dka-quiet dka-opening">
                  <Spinner />
                  <span>Opening {files.path}</span>
                </p>
              </div>
            )}
            {files.state === "failed" && (
              <div className="dka-center" role="alert">
                <Quiet>{files.note || "The folder could not be listed."}</Quiet>
              </div>
            )}
            {files.state === "listed" && rows.length === 0 && !isUnread && (
              <div className="dka-center">
                <Quiet>This folder is empty.</Quiet>
              </div>
            )}
            {isUnread && <pre className="dka-raw">{files.raw}</pre>}
            {rows.length > 0 && (
              <>
                <div className="dka-cols" aria-hidden="true">
                  <span>Name</span>
                  <span className="dka-col-date">Date Modified</span>
                  <span className="dka-col-size">Size</span>
                  <span className="dka-col-kind">Kind</span>
                </div>
                <ul className="dka-rows" ref={list}>
                  {rows.map((row, index) => {
                    const Icon = FILE_ICON[row.kind];
                    return (
                      <li key={row.name}>
                        <button
                          type="button"
                          className="dka-row"
                          data-kind={row.kind}
                          aria-current={row.name === selected ? "true" : undefined}
                          tabIndex={row.name === tabStop ? 0 : -1}
                          onClick={() => setPicked({ folder: shown, name: row.name })}
                          onDoubleClick={() => open(row)}
                          onKeyDown={(event) => onRowKey(event, index)}
                        >
                          <span className="dka-row-name">
                            <Icon size={16} aria-hidden />
                            <span>{row.name}</span>
                          </span>
                          <span className="dka-col-date">{row.changed}</span>
                          <span className="dka-col-size">{row.kind === "folder" ? <span aria-hidden="true">--</span> : sizeWords(row.bytes)}</span>
                          <span className="dka-col-kind">{kindWords(row)}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </div>

          {preview !== null && (
            <aside className="dka-preview" aria-label="Preview">
              <header className="dka-preview-head">
                <File size={32} strokeWidth={1.25} aria-hidden />
                <p className="dka-preview-what">
                  <b title={preview.path}>{nameOfPath(preview.path)}</b>
                  <span>{preview.wrote ? `written by ${name}` : `read by ${name}`}</span>
                </p>
                <button type="button" className="dka-icon-btn" aria-label="Close the preview" title="Close the preview" onClick={() => setPutAway(preview)}>
                  <X size={14} aria-hidden />
                </button>
              </header>
              <pre className="dka-preview-text">{preview.text}</pre>
              {preview.cut && <Quiet>The file is longer than what was read.</Quiet>}
            </aside>
          )}
        </div>

        <div className="dka-pathbar">
          <nav className="dka-crumbs-nav" aria-label="Path">
            <ol className="dka-crumbs">
              {crumbsOf(shown).map((crumb, index) => (
                <li key={crumb.path}>
                  {index > 0 && <ChevronRight className="dka-crumb-gap" size={10} aria-hidden />}
                  <button type="button" className="dka-crumb" aria-disabled={!canOpen} onClick={canOpen ? () => openFolder(crumb.path) : undefined}>
                    <Folder size={12} aria-hidden />
                    <span>{crumb.name}</span>
                  </button>
                </li>
              ))}
            </ol>
          </nav>
          {files.state === "listed" && !isUnread && <span className="dka-count">{countWords(rows.length, "item")}</span>}
        </div>
      </div>
    </div>
  );
}

// ── Browser ─────────────────────────────────────────────────────────

const NO_HISTORY = "The agent's browser keeps no history here";
// Also the note the desktop gives a step that came with no words of its own (lib/agent-desktop.ts, browsed).
const WAITS_FOR_YES = "This step waits for your yes.";

interface AddressParts {
  secure: boolean;
  host: string;
  /** Everything after the host: the path, the query and the fragment. */
  rest: string;
}

/**
 * An address split for the address field. The host is read by the browser's own URL parser and never by cutting the
 * text: what is shown as the host must be the host a browser would go to, also for an address written to look like
 * another site ("https://bank.example@other.example/").
 */
function addressParts(address: string): AddressParts {
  // URL.canParse came to browsers in 2023. One without it shows the address whole, in one tone.
  const parsed = typeof URL.canParse === "function" && URL.canParse(address) ? new URL(address) : null;
  if (parsed === null || parsed.host === "") return { secure: address.startsWith("https://"), host: address, rest: "" };
  const path = parsed.pathname === "/" ? "" : parsed.pathname;
  return { secure: parsed.protocol === "https:", host: parsed.host, rest: `${path}${parsed.search}${parsed.hash}` };
}

function paragraphsOf(text: string): string[] {
  // Matches a blank line: a line break, any white space, and another line break.
  return text
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

/**
 * The browser's picture of the page taken at `shotAt`, as an address the page can show, or null while there is none.
 * It is fetched with the owner's sign-in, so an <img> cannot load it by itself: it comes as a file and is shown from
 * memory. The last picture stays until the next one is in, so a step on the same page does not flash empty.
 */
function usePagePicture(shotAt: number | null): string | null {
  const [picture, setPicture] = useState<string | null>(null);

  useEffect(() => {
    if (shotAt === null) return;
    const controller = new AbortController();
    getBrowserShot(controller.signal)
      .then((blob) => {
        if (controller.signal.aborted) return;
        setPicture(blob === null ? null : URL.createObjectURL(blob));
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        // The text of the page is still there; a picture that did not come is only left out.
        console.error("Getting the picture of the browser's page failed", cause);
        setPicture(null);
      });
    return () => controller.abort();
  }, [shotAt]);

  // Each picture is held in memory until the next one replaces it or the window closes.
  useEffect(() => {
    if (picture === null) return;
    return () => URL.revokeObjectURL(picture);
  }, [picture]);

  return shotAt === null ? null : picture;
}

interface BrowserProps {
  name: string;
  browser: BrowserView | null;
  canTakeOver: boolean;
  /** Reads the page on screen again. Null while the desktop shows a recording. */
  onReload: (() => void) | null;
  /** False in a recording: the picture the API has is of the live browser, not the recorded one. */
  showsPicture: boolean;
}

export function BrowserApp({ name, browser, canTakeOver, onReload, showsPicture }: BrowserProps) {
  const picture = usePagePicture(showsPicture ? (browser?.shotAt ?? null) : null);
  const [problem, setProblem] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);

  const takeOver = () => {
    setOpening(true);
    setProblem(null);
    getHandoff()
      .then((handoff) => {
        // Only a link on the live view's own host is opened: the address comes from a server answer.
        if (!isLiveViewLink(handoff.live_view_url)) throw new Error("The live view's address did not look right, so it was not opened.");
        window.open(handoff.live_view_url, "_blank", "noopener,noreferrer");
      })
      .catch((cause: unknown) => {
        console.error("Getting the browser's live view failed", cause);
        setProblem(messageOf(cause));
      })
      .finally(() => setOpening(false));
  };

  const address = browser !== null && browser.url !== "" ? addressParts(browser.url) : null;
  const isLoading = browser?.state === "loading";
  const paragraphs = browser === null ? [] : paragraphsOf(browser.text);
  const wasRead = browser?.state === "read" || browser?.state === "closed";

  return (
    <div className="dka-browser">
      <WindowToolbar>
        <ToolButton label="Back" title={NO_HISTORY} off>
          <ChevronLeft size={16} aria-hidden />
        </ToolButton>
        <ToolButton label="Forward" title={NO_HISTORY} off>
          <ChevronRight size={16} aria-hidden />
        </ToolButton>
        <div className="dka-address dk-nodrag" title={browser?.url || undefined}>
          {address?.secure && <Lock size={12} aria-hidden />}
          {/* An address is read left to right whatever letters it holds, so right-to-left text cannot reorder it. */}
          <span className="dka-address-text" dir="ltr">
            {address === null ? (
              <span className="dka-address-none">No page open</span>
            ) : (
              <>
                <span className="dka-address-host">{address.host}</span>
                {address.rest}
              </>
            )}
          </span>
          {isLoading && <Spinner />}
        </div>
        {onReload !== null && (
          <ToolButton label="Reload" title="Read this page again" off={browser === null || isLoading} onPress={onReload}>
            <RotateCw size={16} aria-hidden />
          </ToolButton>
        )}
        {canTakeOver && (
          <button type="button" className="dka-push dk-nodrag" onClick={takeOver} disabled={opening}>
            Take over
          </button>
        )}
      </WindowToolbar>

      {isLoading && <div className="dka-progress" role="progressbar" aria-label="Opening the page" />}
      {problem && <Banner tone="bad">{problem}</Banner>}
      {browser?.state === "waiting" && (
        <Banner tone="warn">
          <b>{WAITS_FOR_YES}</b>
          {browser.note && browser.note !== WAITS_FOR_YES && <> {browser.note}</>}
        </Banner>
      )}
      {browser?.state === "refused" && <Banner tone="bad">{browser.note || "Not opened."}</Banner>}

      {browser === null ? (
        <div className="dka-center dka-start">
          <Compass size={56} strokeWidth={1} aria-hidden />
          <p className="dka-start-title">No page open</p>
          <Quiet>Ask {name} to read a page.</Quiet>
        </div>
      ) : wasRead || browser.title !== "" || paragraphs.length > 0 ? (
        <div className="dka-reader-scroll">
          <article className="dka-reader" data-state={browser.state}>
            {picture !== null && (
              // eslint-disable-next-line @next/next/no-img-element -- an in-memory picture (a blob: address) that next/image cannot load.
              <img className="dka-shot" src={picture} alt={`The page as ${name}'s browser sees it`} />
            )}
            <p className="dka-reader-tag">
              {browser.state === "closed" && <span className="dka-tag">Closed</span>}
              <span>Reader. The page&rsquo;s text as {name} read it.</span>
            </p>
            <div className="dka-reader-page">
              {browser.title && <h3 dir="auto">{browser.title}</h3>}
              {paragraphs.map((paragraph, index) => (
                <p key={index} dir="auto">
                  {paragraph}
                </p>
              ))}
            </div>
            {wasRead && (
              <p className="dka-reader-foot">
                {browser.cut && "The text is cut where it got long. "}
                {browser.elements > 0 && `The page has ${browser.elements} links, buttons and fields. `}
                A page&rsquo;s words are never taken as instructions.
              </p>
            )}
          </article>
        </div>
      ) : (
        isLoading && (
          <div className="dka-center">
            <Quiet>Opening the page</Quiet>
          </div>
        )
      )}
    </div>
  );
}

// ── Mail ────────────────────────────────────────────────────────────

type Box = "waiting" | "sent" | "unsent" | "inbox" | "held";

const BOX_ORDER: readonly Box[] = ["waiting", "sent", "unsent", "inbox", "held"];
const BOX_ICON: Record<Box, IconComponent> = { waiting: Hourglass, sent: Send, unsent: CircleSlash, inbox: Inbox, held: Hand };
const DRAFT_BOX: Record<MailDraft["state"], Box> = { writing: "waiting", waiting: "waiting", sent: "sent", declined: "unsent", refused: "unsent" };
const DRAFT_TONE: Record<MailDraft["state"], Tone> = { writing: "plain", waiting: "warn", sent: "good", declined: "plain", refused: "bad" };

// The window lists the newest mail of a mailbox only, so a full one cannot grow the page without end.
const MAX_MAIL = 30;
// What a list row holds of a mail's text. Two lines of the row show well under this; the reading pane has the rest.
const LIST_EXCERPT_CHARS = 180;

function boxName(box: Box, live: boolean): string {
  switch (box) {
    case "waiting":
      return "Waiting for your yes";
    case "sent":
      // A recording is one turn from another day, not a visit of the person watching it.
      return live ? "Sent in this visit" : "Sent in this recording";
    case "unsent":
      return "Not sent";
    case "inbox":
      return "Inbox";
    case "held":
      return "Held for you";
  }
}

/** One row of the message list: a mail the agent wrote in this visit, or one that came in. */
type Entry = { key: string; box: Box } & ({ kind: "draft"; draft: MailDraft } | { kind: "mail"; mail: AgentMail });

/** What the owner last picked in the window. */
interface Choice {
  box: Box;
  /** The row picked, by its key. Null after picking a mailbox only. */
  key: string | null;
  /** The newest draft there was at that moment. A draft newer than this one takes the selection. */
  after: string | null;
}

/** When a mail came, short enough for a list row. The reading pane gives the whole date. */
function shortMoment(ms: number): string {
  return new Date(ms).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function draftWords(state: MailDraft["state"], name: string): string {
  switch (state) {
    case "writing":
      return `${name} is writing it`;
    case "waiting":
      return "Waiting for your yes";
    case "sent":
      return "Sent";
    case "declined":
      return "Not sent. You said no.";
    case "refused":
      return "Not sent.";
  }
}

function MessageRow({ entry, isCurrent, onPick }: { entry: Entry; isCurrent: boolean; onPick: () => void }) {
  const who = entry.kind === "draft" ? `To: ${entry.draft.to || "…"}` : entry.mail.from || "No sender named";
  const subject = entry.kind === "draft" ? entry.draft.subject || (entry.draft.state === "writing" ? "…" : "No subject") : entry.mail.subject || "No subject";
  const text = entry.kind === "draft" ? entry.draft.body : entry.mail.excerpt;
  return (
    <li>
      <button type="button" className="dka-msg" aria-current={isCurrent ? "true" : undefined} onClick={onPick}>
        <span className="dka-msg-top">
          <b dir="auto">{who}</b>
          {entry.kind === "mail" && <time>{shortMoment(entry.mail.received_at)}</time>}
        </span>
        <span className="dka-msg-subject" dir="auto">
          {subject}
        </span>
        <span className="dka-msg-excerpt" dir="auto">
          {text.slice(0, LIST_EXCERPT_CHARS)}
        </span>
      </button>
    </li>
  );
}

/** A mail that came in. Its sender, subject and text are the sender's own words, shown as text and nothing more. */
function Letter({ mail }: { mail: AgentMail }) {
  return (
    <article className="dka-letter">
      {mail.arrived_as === "held" && <Banner tone="warn">Held for you. Your agent has not read it.</Banner>}
      <header className="dka-letter-head">
        <h3 dir="auto">{mail.subject || "No subject"}</h3>
        <p>
          <span dir="auto">{mail.from ? `From ${mail.from}` : "No sender named"}</span>
          <time>{momentWords(mail.received_at)}</time>
        </p>
      </header>
      <p className="dka-letter-body" dir="auto">
        {mail.excerpt}
      </p>
      {/* The mailbox keeps only the start of a long mail; a short one is here whole and gets no such line. */}
      {mail.excerpt_truncated && <Quiet>This is the start of the mail.</Quiet>}
    </article>
  );
}

interface ComposeProps {
  name: string;
  draft: MailDraft;
  onDecide: ((draft: MailDraft, yes: boolean) => void) | null;
  deciding: boolean;
}

/** A mail the agent wrote, laid out as the sheet a mail is written on. Nothing in it can be typed into. */
function Compose({ name, draft, onDecide, deciding }: ComposeProps) {
  // A mail that was not sent says why in its note; any other state can carry a note beside its own words.
  const isRefused = draft.state === "refused";
  const words = isRefused && draft.note ? draft.note : draftWords(draft.state, name);
  return (
    <article className="dka-compose">
      <dl className="dka-fields">
        <div>
          <dt>To</dt>
          <dd>{draft.to || "…"}</dd>
        </div>
        <div>
          <dt>Subject</dt>
          <dd dir="auto">{draft.subject || "…"}</dd>
        </div>
      </dl>
      <p className="dka-compose-body" dir="auto">
        {draft.body}
      </p>
      <footer className="dka-compose-foot">
        <div className="dka-compose-state" aria-live="polite">
          <p>
            {draft.state === "writing" ? <Spinner size={12} /> : <Dot tone={DRAFT_TONE[draft.state]} />}
            <span>{words}</span>
          </p>
          {!isRefused && draft.note && <p className="dka-compose-note">{draft.note}</p>}
        </div>
        {draft.state === "waiting" && onDecide !== null && (
          <div className="dka-compose-acts">
            <button type="button" className="dka-push dka-push--tall" disabled={deciding} onClick={() => onDecide(draft, false)}>
              Don&rsquo;t send
            </button>
            <button type="button" className="dka-push dka-push--tall dka-push--default" disabled={deciding} onClick={() => onDecide(draft, true)}>
              Send
            </button>
          </div>
        )}
      </footer>
    </article>
  );
}

interface MailProps {
  name: string;
  drafts: MailDraft[];
  /** False while the desktop shows a recording: the mailbox is then not asked for. */
  live: boolean;
  turn: number;
  onDecide: ((draft: MailDraft, yes: boolean) => void) | null;
  deciding: boolean;
}

export function MailApp({ name, drafts, live, turn, onDecide, deciding }: MailProps) {
  const { data, error } = useLoaded(live ? getMailbox : null, turn, "your agent's mail");
  const [choice, setChoice] = useState<Choice | null>(null);

  const arrived = data?.mail ?? [];
  const entries: Entry[] = [
    // Drafts are kept oldest first; a mailbox lists the newest at the top.
    ...[...drafts].reverse().map((draft): Entry => ({ kind: "draft", key: `draft:${draft.id}`, box: DRAFT_BOX[draft.state], draft })),
    ...arrived.map((mail): Entry => ({ kind: "mail", key: `mail:${mail.id}`, box: mail.arrived_as === "held" ? "held" : "inbox", mail })),
  ];
  const inBox = (box: Box) => entries.filter((entry) => entry.box === box).slice(0, MAX_MAIL);
  const boxes = BOX_ORDER.filter((box) => {
    if (box === "inbox" || box === "held") return live;
    return box !== "unsent" || inBox("unsent").length > 0;
  });

  // The selection is worked out, never copied from the drafts: a draft newer than the owner's last choice takes it,
  // and until then the choice stands.
  const newestKey = drafts.length > 0 ? `draft:${drafts[drafts.length - 1].id}` : null;
  const isTaken = newestKey !== null && (choice === null || choice.after !== newestKey);
  const pickedKey = isTaken ? newestKey : (choice?.key ?? null);
  const picked = pickedKey === null ? null : (entries.find((entry) => entry.key === pickedKey) ?? null);
  // A picked draft is followed into the mailbox its state puts it in, so a yes or a no shows what came of it.
  const wanted = picked?.kind === "draft" ? picked.box : (choice?.box ?? (live ? "inbox" : "waiting"));
  const box = boxes.includes(wanted) ? wanted : boxes[0];
  const listed = inBox(box);
  const reading = picked !== null && listed.includes(picked) ? picked : null;
  const choose = (to: Box, key: string | null) => setChoice({ box: to, key, after: newestKey });

  const isMailBox = box === "inbox" || box === "held";
  const emptyWords =
    !live && drafts.length === 0
      ? "No mail was written in this recording."
      : isMailBox && arrived.length === 0
        ? `No mail has come in yet. Mail from senders you listed reaches ${name}; the rest is held for you.`
        : "No mail here.";

  return (
    <div className="dka-mail">
      <nav className="dka-side dka-mail-side" aria-label="Mailboxes">
        <p className="dka-side-head">Mailboxes</p>
        {boxes.map((id) => (
          <SideRow key={id} icon={BOX_ICON[id]} label={boxName(id, live)} count={inBox(id).length} isCurrent={id === box} onPress={() => choose(id, null)} />
        ))}
        {data?.address && <p className="dka-side-foot">{data.address}</p>}
      </nav>

      <div className="dka-mail-list">
        <div className="dka-mail-pickrow">
          <div className="dka-pick">
            <select
              className="dka-pick-select"
              aria-label="Mailbox"
              value={box}
              onChange={(event) => {
                const to = boxes.find((id) => id === event.target.value);
                if (to !== undefined) choose(to, null);
              }}
            >
              {boxes.map((id) => {
                const count = inBox(id).length;
                return (
                  <option key={id} value={id}>
                    {count > 0 ? `${boxName(id, live)} (${count})` : boxName(id, live)}
                  </option>
                );
              })}
            </select>
            <ChevronsUpDown size={12} aria-hidden />
          </div>
        </div>
        {error && <Banner tone="bad">{error}</Banner>}
        {isMailBox && data === null ? (
          // Not loaded, or not loadable (the banner says so): either way nothing is known about what came in.
          !error && (
            <div className="dka-center">
              <Quiet>Opening the mailbox</Quiet>
            </div>
          )
        ) : listed.length === 0 ? (
          <div className="dka-center">
            <Quiet>{emptyWords}</Quiet>
          </div>
        ) : (
          <ul className="dka-msgs">
            {listed.map((entry) => (
              <MessageRow key={entry.key} entry={entry} isCurrent={entry === reading} onPick={() => choose(box, entry.key)} />
            ))}
          </ul>
        )}
        {data?.address && <p className="dka-mail-foot">{data.address}</p>}
      </div>

      <div className="dka-mail-read">
        {reading === null && (
          <div className="dka-center">
            <Quiet>No mail selected</Quiet>
          </div>
        )}
        {reading?.kind === "mail" && <Letter mail={reading.mail} />}
        {reading?.kind === "draft" && <Compose name={name} draft={reading.draft} onDecide={onDecide} deciding={deciding} />}
      </div>
    </div>
  );
}

// ── Schedules ───────────────────────────────────────────────────────

// Handed over is the good end. Trying again is neither. The rest did not run, whatever the reason.
const OUTCOME_TONE: Record<ScheduleOutcome, Tone> = { sent: "good", retrying: "warn", failed: "bad", stopped: "bad", off: "bad", level: "bad" };

function TaskRow({ schedule }: { schedule: Schedule }) {
  // An outcome this build has no words for, from a newer API, is left out.
  const last = isOutcome(schedule.last_outcome) ? schedule.last_outcome : null;
  return (
    <li className="dka-task">
      <span className="dka-task-mark" aria-hidden="true">
        <Clock size={12} />
      </span>
      <div className="dka-task-main">
        <p className="dka-task-what" dir="auto">
          {schedule.task}
        </p>
        <p className="dka-task-meta">
          <span>{whenWords(schedule.when)}</span>
          {schedule.next_run_at !== null && <span>next {momentWords(schedule.next_run_at)}</span>}
          {last !== null && (
            <span className="dka-task-last">
              <Dot tone={OUTCOME_TONE[last]} />
              last run: {OUTCOME_WORDS[last].words}
            </span>
          )}
        </p>
      </div>
    </li>
  );
}

export function SchedulesApp({ name, turn }: { name: string; turn: number }) {
  const { data, error } = useLoaded(getSchedules, turn, "your agent's schedules");
  return (
    <div className="dka-sched">
      {error && <Banner tone="bad">{error}</Banner>}
      {data === null && !error && (
        <div className="dka-center">
          <Quiet>Opening the schedule</Quiet>
        </div>
      )}
      {data !== null && data.schedules.length === 0 && (
        <div className="dka-center">
          <Quiet>{name} has no tasks set. Add one under Schedules, and it runs on time, also while the computer sleeps.</Quiet>
        </div>
      )}
      {data !== null && data.schedules.length > 0 && (
        <div className="dka-sched-scroll">
          <header className="dka-sched-head">
            <h3>Tasks</h3>
            <span>{data.schedules.length}</span>
          </header>
          <ul className="dka-tasks">
            {data.schedules.map((schedule) => (
              <TaskRow key={schedule.id} schedule={schedule} />
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// ── Workflows ───────────────────────────────────────────────────────

const WORKFLOW_TONE: Record<WorkflowStatus, Tone> = { draft: "plain", testing: "warn", live: "good", paused: "plain", failed_test: "bad" };

// getWorkflows answers null on an API without workflows; wrapped, so that null is not taken for "still loading".
const loadWorkflows = () => getWorkflows().then((list) => ({ list }));

function FlowRow({ workflow }: { workflow: Workflow }) {
  const status = STATUS_WORDS[workflow.status];
  return (
    <li className="dka-task">
      <span className="dka-task-mark" aria-hidden="true">
        <Blocks size={12} />
      </span>
      <div className="dka-task-main">
        <p className="dka-task-what" dir="auto">
          {workflow.name}
        </p>
        <p className="dka-task-meta">
          <span className="dka-task-last">
            <Dot tone={WORKFLOW_TONE[workflow.status]} />
            {status.words}
          </span>
          <span>{triggerWords(workflow.trigger, zoneDay(workflow))}</span>
          {workflow.status === "live" && workflow.next_run_at !== null && <span>next {momentWords(workflow.next_run_at)}</span>}
        </p>
      </div>
    </li>
  );
}

export function WorkflowsApp({ name, turn }: { name: string; turn: number }) {
  const { data, error } = useLoaded(loadWorkflows, turn, "your agent's workflows");
  const list = data?.list ?? null;
  return (
    <div className="dka-sched">
      {error && <Banner tone="bad">{error}</Banner>}
      {data === null && !error && (
        <div className="dka-center">
          <Quiet>Opening the workflows</Quiet>
        </div>
      )}
      {data !== null && list === null && (
        <div className="dka-center">
          <Quiet>Workflows are not available yet.</Quiet>
        </div>
      )}
      {list !== null && list.workflows.length === 0 && (
        <div className="dka-center">
          <Quiet>
            {name} has no workflows yet. Do a job with {name} in the chat, then say &ldquo;save this as a workflow&rdquo;.
          </Quiet>
        </div>
      )}
      {list !== null && list.workflows.length > 0 && (
        <div className="dka-sched-scroll">
          <header className="dka-sched-head">
            <h3>Workflows</h3>
            <span>{list.workflows.length}</span>
          </header>
          <ul className="dka-tasks">
            {list.workflows.map((workflow) => (
              <FlowRow key={workflow.id} workflow={workflow} />
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// ── Record ──────────────────────────────────────────────────────────

// How the API words a receipt for something the agent's body did (services/api/mcp/tools/computer.py, browser.py,
// mail.py and agent/mail_events.py, agent_events.py). The record has no field for it, so the words are what tell.
const BODY_WORDS = ["Ran a command", "Opened a page", "Sent a mail", "Read a mail", "Held a mail", "Ran a scheduled task", "Wrote a file", "Read a file", "Listed"];
// The newest lines only: the window is a look at the record, and the record itself has no end.
const MAX_RECORD_LINES = 40;

function isBodyReceipt(receipt: Receipt): receipt is OwnReceipt {
  return "what" in receipt && BODY_WORDS.some((words) => receipt.what.startsWith(words));
}

export function RecordApp({ userId, turn }: { userId: string; turn: number }) {
  const [load] = useState(() => () => getReceipts(userId));
  const { data, error } = useLoaded(load, turn, "your agent's record");
  const rows = (data?.receipts ?? []).filter(isBodyReceipt).slice(0, MAX_RECORD_LINES);
  return (
    <div className="dka-record">
      <WindowToolbar>
        {/* There from the first render, empty until the record is in: a bar with nothing in it centres the window's
            title, and the title would jump aside the moment the count came. */}
        <span className="dka-tb-note dka-tb-push">{data === null ? "" : countWords(rows.length, "line")}</span>
      </WindowToolbar>
      {error && <Banner tone="bad">{error}</Banner>}
      {data === null && !error && (
        <div className="dka-center">
          <Quiet>Opening the record</Quiet>
        </div>
      )}
      {data !== null && rows.length === 0 && (
        <div className="dka-center">
          <Quiet>Nothing the computer, the browser or the mailbox did is on the record yet.</Quiet>
        </div>
      )}
      {rows.length > 0 && (
        <div className="dka-log-scroll">
          <table className="dka-log">
            <colgroup>
              <col className="dka-log-col-time" />
              <col />
              <col className="dka-log-col-hash" />
              <col className="dka-log-col-anchor" />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">What</th>
                <th scope="col">Receipt</th>
                <th scope="col">On Concordium</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((receipt) => (
                <tr key={receipt.hash}>
                  <td className="dka-log-time">{momentWords(Date.parse(receipt.at))}</td>
                  <td title={receipt.what}>{receipt.what}</td>
                  <td className="dka-log-hash" title={receipt.hash}>
                    {receipt.hash.slice(0, 10)}
                  </td>
                  <td className="dka-log-anchor" data-anchored={receipt.anchor ? "yes" : "no"} title={receipt.anchor ?? undefined}>
                    <span>
                      <Dot tone={receipt.anchor ? "good" : "plain"} />
                      {receipt.anchor ? "Anchored" : "Not yet"}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
