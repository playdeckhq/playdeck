"use client";

import { useCallback, useEffect, useReducer, useRef, useState, type Dispatch, type RefObject } from "react";
import { ContextMenu } from "radix-ui";

import {
  MODE_WORDS,
  computerPhase,
  getComputer,
  listFolder,
  readFileAt,
  runOnComputer,
  saveComputer,
  setNetworkMode,
  sizeWords,
  sleepComputer,
  timeWords,
  type AgentLevel,
  type ComputerAnswer,
  type ComputerPhase,
  type ComputerToolAnswer,
  type NetworkMode,
} from "@/lib/agent-console";
import { NEW_BOOK, ownTurnSent, workingPhase, type FeedBook } from "@/lib/agent-activity";
import {
  APP_NAMES,
  DESK_APPS,
  EMPTY_DESK,
  deskClockWords,
  deskReducer,
  frontApp,
  inOwnerWords,
  type DeskAction,
  type DeskApp,
  type DeskRecording,
  type DeskState,
  type MailDraft,
} from "@/lib/agent-desktop";
import { WINDOWS, keptInside, openingRect, smallest, zoomedRect, type Rect, type Size } from "@/lib/agent-desktop-layout";
import { decideApproval, streamTurn } from "@/lib/agent-stream";
import { ApiError } from "@/lib/api";
import { messageOf } from "@/lib/concordium";

import { AboutPanel } from "./AboutPanel";
import { BrowserApp, FilesApp, MailApp, RecordApp, SchedulesApp, WorkflowsApp } from "./apps";
import { MarketApp } from "./MarketApp";
import { ChatApp } from "./ChatApp";
import { DeskWindow } from "./DeskWindow";
import { Dock } from "./Dock";
import { MenuBar, type MenuActions } from "./MenuBar";
import { Notices, type Notice } from "./Notices";
import { TerminalApp } from "./TerminalApp";
import { useActivityFeed } from "./useActivityFeed";

interface DesktopProps {
  name: string;
  level: AgentLevel;
  userId: string;
  /** When set, the desktop plays this recording and asks the API for nothing. */
  recording?: DeskRecording;
}

const PHASE_WORDS: Record<ComputerPhase, string> = {
  asleep: "Asleep",
  starting: "Waking up",
  awake: "Awake",
  stopping: "Going to sleep",
  off: "Off",
};

// What the agent is doing while a tool call is open, said under the conversation.
const WORKING_WORDS: Record<string, string> = {
  run_command: "Running a command",
  list_files: "Looking in a folder",
  read_file: "Reading a file",
  write_file: "Writing a file",
  browser_open: "Opening a page",
  browser_act: "Working on the page",
  browser_close: "Closing the browser",
  read_agent_mail: "Reading its mail",
  send_agent_mail: "Writing a mail",
  save_workflow: "Saving a workflow",
  update_workflow: "Changing a workflow",
  test_workflow: "Starting a test run",
  run_workflow: "Starting a workflow",
  sell_item: "Listing an item",
  search_market: "Searching the market",
  make_offer: "Making an offer",
  respond_to_offer: "Answering an offer",
  buy_digital: "Buying a file",
  start_commission: "Ordering custom work",
  deliver_commission: "Delivering custom work",
};

/** How often the menu bar asks how the computer is. Asking never wakes it. */
const STATUS_EVERY_MS = 10_000;
// A recording plays at the pace it happened, except that no wait is longer than this.
const LONGEST_WAIT_MS = 1_200;
// A notice about something the owner just did (a save, a sleep) leaves by itself after this long.
const NOTE_STAYS_MS = 7_000;
// In a recording only the apps the agent's own work opens are on the dock: the rest need a live agent to ask.
const RECORDED_APPS: readonly DeskApp[] = ["chat", "terminal", "files", "browser", "mail"];
// How much of a reply a notice shows.
const NOTICE_CHARS = 150;
// Any run of spaces, tabs and line breaks: a notice shows a reply as one line.
const WHITE_SPACE = /\s+/g;

function useComputer(live: boolean, turn: number): ComputerAnswer | null {
  const [answer, setAnswer] = useState<ComputerAnswer | null>(null);
  useEffect(() => {
    if (!live) return;
    let cancelled = false;
    const load = () => {
      getComputer()
        .then((loaded) => {
          if (!cancelled) setAnswer(loaded);
        })
        // The menu bar keeps what it last knew; the Computer tab is where a failure is told in full.
        .catch((cause: unknown) => console.error("Asking how the agent's computer is failed", cause));
    };
    load();
    const timer = window.setInterval(load, STATUS_EVERY_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [live, turn]);
  return answer;
}

/** The viewer's own day, time and time zone. Null until the first tick, so the server and the browser render the same. */
function useLocalClock(): string | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const first = window.setTimeout(tick, 0);
    const timer = window.setInterval(tick, 20_000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, []);
  return now === null ? null : deskClockWords(now);
}

/** The size of the desktop under the menu bar, kept up to date as the page or the screen changes. */
function useArea(): [RefObject<HTMLDivElement | null>, Size | null] {
  const surface = useRef<HTMLDivElement>(null);
  const [area, setArea] = useState<Size | null>(null);
  useEffect(() => {
    const box = surface.current;
    if (box === null) return;
    const watcher = new ResizeObserver(() => setArea({ w: box.clientWidth, h: box.clientHeight }));
    watcher.observe(box);
    return () => watcher.disconnect();
  }, []);
  return [surface, area];
}

type Playback = "ready" | "playing" | "ended";

function useReplay(recording: DeskRecording | undefined, dispatch: Dispatch<DeskAction>): { playback: Playback; play: () => void } {
  // The index of the next event to show; null before the first press of Play.
  const [step, setStep] = useState<number | null>(null);
  const total = recording?.events.length ?? 0;
  useEffect(() => {
    if (recording === undefined || step === null || step >= total) return;
    const gap = step === 0 ? 500 : recording.events[step].at - recording.events[step - 1].at;
    const timer = window.setTimeout(() => {
      dispatch({ kind: "event", event: recording.events[step].event });
      setStep(step + 1);
    }, Math.min(LONGEST_WAIT_MS, Math.max(0, gap)));
    return () => window.clearTimeout(timer);
  }, [recording, step, total, dispatch]);
  const play = () => {
    if (recording === undefined) return;
    dispatch({ kind: "reset" });
    dispatch({ kind: "open", app: "chat" });
    dispatch({ kind: "asked", message: recording.asked });
    setStep(0);
  };
  return { playback: step === null ? "ready" : step >= total ? "ended" : "playing", play };
}

function workingWords(desk: DeskState): string {
  const open = Object.values(desk.calls)[0];
  return open === undefined ? "Thinking" : WORKING_WORDS[open.tool] ?? "Working";
}

/** What the owner's yes or no did to a staged mail, read from the API's answer to the decision. */
function afterDecision(yes: boolean, answer: unknown): Pick<MailDraft, "state" | "note"> {
  if (!yes) return { state: "declined", note: null };
  const result = answer !== null && typeof answer === "object" ? (answer as { result?: unknown }).result : null;
  const fields = result !== null && typeof result === "object" ? (result as Record<string, unknown>) : {};
  if (fields.sent === true) return { state: "sent", note: null };
  const why = typeof fields.error_message === "string" ? fields.error_message : "You said yes, but the mail did not go.";
  return { state: "refused", note: why };
}

function clipped(text: string): string {
  const oneLine = text.replace(WHITE_SPACE, " ").trim();
  return oneLine.length > NOTICE_CHARS ? `${oneLine.slice(0, NOTICE_CHARS)}…` : oneLine;
}

type DirectTool = "run_command" | "list_files" | "read_file";

/** The agent's own desktop: a menu bar, windows that open as it works, and its apps on a dock. */
export function Desktop({ name, level, userId, recording }: DesktopProps) {
  const live = recording === undefined;
  const [desk, dispatch] = useReducer(deskReducer, live, (isLive): DeskState => (isLive ? { ...EMPTY_DESK, open: ["chat"] } : EMPTY_DESK));
  // Windows the owner moved or resized. One that was never touched follows the size of the desktop.
  const [rects, setRects] = useState<Partial<Record<DeskApp, Rect>>>({});
  const [zoomed, setZoomed] = useState<readonly DeskApp[]>([]);
  const [full, setFull] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [deciding, setDeciding] = useState(false);
  // The length of the conversation when its newest reply was put away as a notice.
  const [putAwayAt, setPutAwayAt] = useState(0);
  const [note, setNote] = useState<{ title: string; text: string } | null>(null);
  // The point of the recording's playing at which the owner put its notice away.
  const [recordingNoticeClosed, setRecordingNoticeClosed] = useState<Playback | null>(null);
  // Goes up after every answer and every decision, so the status and the open windows ask again.
  const [turn, setTurn] = useState(0);
  // How many of the owner's own commands and folder openings are on their way.
  const [onTheWay, setOnTheWay] = useState(0);
  // Menus and panels are drawn inside the desktop's own element, where its colours are set.
  const [root, setRoot] = useState<HTMLDivElement | null>(null);

  const conversation = useRef<string | null>(null);
  const sending = useRef<AbortController | null>(null);
  // Whether this API lets the owner use the computer directly. Not known until the first try answers.
  const direct = useRef<"unknown" | "there" | "missing">("unknown");
  const directCount = useRef(0);
  // What the activity feed has read, and which of its turns are this page's own (lib/agent-activity.ts).
  const feedBook = useRef<FeedBook>(NEW_BOOK);

  const [surface, area] = useArea();
  const computer = useComputer(live, turn);
  const clock = useLocalClock();
  const { playback, play } = useReplay(recording, dispatch);
  const nextTurn = useCallback(() => setTurn((count) => count + 1), []);
  useActivityFeed(live, feedBook, desk.busy, dispatch, nextTurn);

  // Leaving the page ends a turn that is still streaming.
  useEffect(() => () => sending.current?.abort(), []);

  // Escape leaves the full screen, as it does everywhere else.
  useEffect(() => {
    if (!full) return;
    const onKey = (event: KeyboardEvent) => {
      // An open menu takes the key for itself (it marks the event as handled); only a free Escape leaves.
      if (event.key === "Escape" && !event.defaultPrevented) setFull(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [full]);

  useEffect(() => {
    if (note === null) return;
    const timer = window.setTimeout(() => setNote(null), NOTE_STAYS_MS);
    return () => window.clearTimeout(timer);
  }, [note]);

  const ask = useCallback((message: string) => {
    // One turn at a time: the agent's computer is one machine.
    if (sending.current !== null) return;
    const controller = new AbortController();
    sending.current = controller;
    // The page names a new conversation itself, so the activity feed's copy of this turn is known as its own from
    // the turn's first event, and is not shown a second time.
    conversation.current ??= crypto.randomUUID();
    feedBook.current = ownTurnSent(feedBook.current, conversation.current);
    dispatch({ kind: "asked", message });
    streamTurn({
      message,
      conversationId: conversation.current,
      signal: controller.signal,
      onEvent: (event) => {
        if (event.type === "done" && typeof event.conversation_id === "string") conversation.current = event.conversation_id;
        dispatch({ kind: "event", event });
      },
    })
      // A stream that ends without its last event still ends the turn.
      .then(() => dispatch({ kind: "event", event: { type: "done" } }))
      .catch((cause: unknown) => {
        if (cause instanceof DOMException && cause.name === "AbortError") return;
        console.error("A turn on the agent's desktop failed", cause);
        dispatch({ kind: "failed", message: messageOf(cause) });
      })
      .finally(() => {
        sending.current = null;
        setTurn((count) => count + 1);
      });
  }, []);

  /**
   * Something the owner does on the computer themselves: a command typed at the prompt, a folder or a file opened.
   * It goes straight to the computer and is drawn by the same events as the agent's own tool calls. An API without
   * the direct routes answers 404, and from then on the agent is asked to do it instead (`viaAgent`).
   */
  const onComputer = useCallback(
    (tool: DirectTool, args: Record<string, string>, call: () => Promise<ComputerToolAnswer>, viaAgent: string) => {
      if (direct.current === "missing") return ask(viaAgent);
      directCount.current += 1;
      const id = `you-${directCount.current}`;
      const begin = () => {
        dispatch({ kind: "event", event: { type: "tool_call_start", id, name: tool, by: "you" } });
        dispatch({ kind: "event", event: { type: "tool_call_end", id, name: tool, arguments: args } });
      };
      // Until the first answer nothing is drawn: if the routes are missing, the agent's own call draws it.
      const isKnown = direct.current === "there";
      if (isKnown) begin();
      setOnTheWay((count) => count + 1);
      call()
        .then((result) => {
          direct.current = "there";
          if (!isKnown) begin();
          dispatch({ kind: "event", event: { type: "tool_result", id, name: tool, result: inOwnerWords(result) } });
        })
        .catch((cause: unknown) => {
          if (!isKnown && cause instanceof ApiError && (cause.status === 404 || cause.status === 405)) {
            direct.current = "missing";
            ask(viaAgent);
            return;
          }
          console.error(`Using the agent's computer directly (${tool}) failed`, cause);
          if (!isKnown) begin();
          const result = { status: "error", error: "not_reached", error_message: messageOf(cause) };
          dispatch({ kind: "event", event: { type: "tool_result", id, name: tool, result } });
        })
        .finally(() => {
          setOnTheWay((count) => count - 1);
          setTurn((count) => count + 1);
        });
    },
    [ask],
  );

  // After the agent read or wrote a file, Files lists that file's folder (lib/agent-desktop.ts, relistAfter). It asks
  // the computer directly; on an API without the direct routes it shows what it had, and never asks the agent.
  const relist = live ? desk.files.relist : null;
  useEffect(() => {
    if (relist === null || direct.current === "missing") return;
    let isGone = false;
    listFolder(relist)
      .then((result) => {
        direct.current = "there";
        if (isGone) return;
        directCount.current += 1;
        const id = `you-${directCount.current}`;
        dispatch({ kind: "event", event: { type: "tool_call_start", id, name: "list_files", by: "you" } });
        dispatch({ kind: "event", event: { type: "tool_call_end", id, name: "list_files", arguments: { path: relist } } });
        dispatch({ kind: "event", event: { type: "tool_result", id, name: "list_files", result: inOwnerWords(result) } });
      })
      .catch((cause: unknown) => {
        if (cause instanceof ApiError && (cause.status === 404 || cause.status === 405)) direct.current = "missing";
        else console.error(`Listing ${relist} after the agent used a file in it failed`, cause);
        if (!isGone) dispatch({ kind: "relisted" });
      });
    return () => {
      isGone = true;
    };
  }, [relist]);

  const runCommand = (cmd: string) =>
    onComputer("run_command", { cmd }, () => runOnComputer(cmd), `Run this command on your computer and show me what it printed:\n\n${cmd}`);
  const openFolder = (path: string) => onComputer("list_files", { path }, () => listFolder(path), `List the folder ${path} on your computer.`);
  const openFile = (path: string) =>
    onComputer("read_file", { path }, () => readFileAt(path), `Read the file ${path} on your computer and tell me in one line what it is.`);

  const decide = (draft: MailDraft, yes: boolean) => {
    if (draft.approvalId === null || deciding) return;
    setDeciding(true);
    decideApproval(draft.approvalId, yes ? "approve" : "decline")
      .then((answer) => {
        const after = afterDecision(yes, answer);
        dispatch({ kind: "draft", id: draft.id, state: after.state, note: after.note ?? undefined });
      })
      .catch((cause: unknown) => {
        console.error("Answering the staged mail failed", cause);
        dispatch({ kind: "draft", id: draft.id, state: "waiting", note: messageOf(cause) });
      })
      .finally(() => {
        setDeciding(false);
        setTurn((count) => count + 1);
      });
  };

  /** Something the owner chose in the menu that changes the computer; what came of it is told in a notice. */
  const system = (title: string, work: () => Promise<string>, failed: string) => {
    work()
      .then((text) => setNote({ title, text }))
      .catch((cause: unknown) => {
        console.error(`${title} from the desktop's menu failed`, cause);
        setNote({ title, text: `${failed} ${messageOf(cause)}` });
      })
      .finally(() => setTurn((count) => count + 1));
  };

  const status = computer?.status ?? null;
  const computerWords = status === null ? null : status.state === "stopped" ? "Paused by you" : PHASE_WORDS[computerPhase(status.computer)];
  // A recording says that it plays; only a live desktop says the agent is working.
  const working = live ? workingPhase(desk.busy, desk.feeds) : null;
  const isPaused = status?.state === "stopped";
  const phase = isPaused ? computerWords : (working ?? computerWords);
  const earlier = (computer?.sessions ?? []).slice(0, 5).reverse();
  const dockApps = live ? DESK_APPS : RECORDED_APPS;
  const front = frontApp(desk);
  const dockBase = area !== null && area.w < 720 ? 36 : full ? 50 : 42;
  // The strip at the bottom the dock stands on: its icons, its own padding and the gap under it.
  const dockHeight = dockBase + 26;
  const isShown = (app: DeskApp) => desk.open.includes(app) && !desk.minimised.includes(app);

  const openApp = (app: DeskApp) => {
    dispatch({ kind: "open", app });
    // Opening the workspace by its icon or the menu means: show me what is in it.
    if (app === "files" && live && desk.files.state === "idle" && onTheWay === 0) openFolder("/workspace");
  };
  const toggleZoom = (app: DeskApp) => setZoomed((held) => (held.includes(app) ? held.filter((item) => item !== app) : [...held, app]));
  const closeApp = (app: DeskApp) => {
    dispatch({ kind: "close", app });
    setZoomed((held) => held.filter((item) => item !== app));
  };

  const actions: MenuActions = {
    about: () => setAboutOpen(true),
    open: openApp,
    close: closeApp,
    minimise: (app) => dispatch({ kind: "minimise", app }),
    zoom: toggleZoom,
    fill: () => setFull(!full),
    mode: (mode: NetworkMode) =>
      system("Network", () => setNetworkMode(mode).then(() => `Internet access is now ${MODE_WORDS[mode].name}.`), "Internet access did not change."),
    save: () =>
      system("Workspace", () => saveComputer().then(({ saved }) => `Saved at ${timeWords(saved.at)}, ${sizeWords(saved.bytes)}.`), "Nothing was saved."),
    sleep: () =>
      system(
        "Computer",
        () => sleepComputer().then((answer) => (answer.computer === "not_running" ? "It was already asleep." : "It is going to sleep.")),
        "It was not put to sleep.",
      ),
  };

  const filesBusy = desk.busy || onTheWay > 0;
  const body = (app: DeskApp) => {
    switch (app) {
      case "chat":
        return (
          <ChatApp
            name={name}
            thread={desk.thread}
            saying={desk.said}
            busy={desk.busy}
            isFeedRunning={desk.feeds.length > 0}
            working={workingWords(desk)}
            error={desk.error}
            onSend={live ? ask : null}
          />
        );
      case "terminal":
        return <TerminalApp name={name} runs={desk.runs} earlier={earlier} onRun={live ? runCommand : null} busy={desk.busy} />;
      case "files":
        return <FilesApp name={name} files={desk.files} onOpenFolder={live ? openFolder : null} onOpenFile={live ? openFile : null} busy={filesBusy} />;
      case "browser": {
        const url = desk.browser?.url ?? "";
        const reload = live && url !== "" ? () => ask(`Open ${url} in your browser again.`) : null;
        return <BrowserApp name={name} browser={desk.browser} canTakeOver={live && level === "facts"} onReload={reload} showsPicture={live} />;
      }
      case "mail":
        return <MailApp name={name} drafts={desk.drafts} live={live} turn={turn} onDecide={live ? decide : null} deciding={deciding} />;
      case "schedules":
        // Both counts only go up, so their sum changes whenever either does: after every turn, and as soon as a
        // schedule tool answered in the middle of one.
        return <SchedulesApp name={name} turn={turn + desk.schedulesChanged} />;
      case "workflows":
        return <WorkflowsApp name={name} turn={turn + desk.workflowsChanged} />;
      case "market":
        return <MarketApp name={name} turn={turn + desk.marketChanged} live={live} />;
      case "record":
        return <RecordApp userId={userId} turn={turn} />;
    }
  };

  const replay = () => {
    setRecordingNoticeClosed(null);
    play();
  };

  const notices: Notice[] = [];
  // While the recording plays its notice is out of the way; the menu bar says that it plays.
  if (recording !== undefined && playback !== "playing" && recordingNoticeClosed !== playback) {
    notices.push({
      id: "recording",
      app: "record",
      title: `A recording of ${recording.agent}`,
      text:
        playback === "ended"
          ? `One real job from ${recording.recordedOn}. Its owner said no to the mail afterwards, so it was never sent.`
          : `One real job from ${recording.recordedOn}, shown as it happened. Nothing here is live.`,
      actions: [{ label: playback === "ready" ? "Play" : "Play again", onPress: replay, isMain: true }],
      onClose: () => setRecordingNoticeClosed(playback),
    });
  }
  if (note !== null) notices.push({ id: `note-${note.title}`, app: "terminal", title: note.title, text: note.text, onClose: () => setNote(null) });
  const lastLine = desk.thread[desk.thread.length - 1];
  const hasNews = desk.error !== null || lastLine?.from === "agent";
  if (!desk.busy && hasNews && !isShown("chat") && putAwayAt !== desk.thread.length) {
    notices.push({
      id: `reply-${desk.thread.length}`,
      app: "chat",
      title: name,
      text: clipped(desk.error ?? lastLine?.text ?? ""),
      actions: [{ label: "Open", onPress: () => dispatch({ kind: "open", app: "chat" }) }],
      onClose: () => setPutAwayAt(desk.thread.length),
    });
  }

  const title = (app: DeskApp) => (app === "terminal" ? `${name} — bash` : APP_NAMES[app]);

  return (
    <div ref={setRoot} className={full ? "dk is-full" : "dk"} data-busy={desk.busy ? "yes" : "no"}>
      <MenuBar
        name={name}
        live={live}
        replay={recording === undefined ? null : { state: playback, play: replay }}
        level={level}
        front={front}
        open={desk.open}
        full={full}
        status={status}
        phase={phase}
        isWorking={!isPaused && working !== null}
        clock={clock}
        container={root}
        actions={actions}
      />

      <div className="dk-surface" ref={surface}>
        <ContextMenu.Root>
          <ContextMenu.Trigger asChild>
            <div className="dk-wall">
              <button
                type="button"
                className="dk-drive"
                onDoubleClick={() => openApp("files")}
                onKeyDown={(event) => event.key === "Enter" && openApp("files")}
                title="Open the workspace"
              >
                <img src="/desktop/icons/drive.webp" alt="" width={46} height={46} draggable={false} aria-hidden />
                <span>workspace</span>
              </button>
            </div>
          </ContextMenu.Trigger>
          <ContextMenu.Portal container={root}>
            <ContextMenu.Content className="dk-pop">
              <ContextMenu.Item className="dk-pop-item" onSelect={() => openApp("chat")}>
                New Message to {name}
              </ContextMenu.Item>
              <ContextMenu.Item className="dk-pop-item" onSelect={() => openApp("files")}>
                Open Workspace
              </ContextMenu.Item>
              <ContextMenu.Item className="dk-pop-item" onSelect={() => openApp("terminal")}>
                New Terminal Window
              </ContextMenu.Item>
              <ContextMenu.Separator className="dk-pop-line" />
              <ContextMenu.Item className="dk-pop-item" onSelect={() => setFull(!full)}>
                {full ? "Leave Full Screen" : "Enter Full Screen"}
              </ContextMenu.Item>
              <ContextMenu.Item className="dk-pop-item" onSelect={() => setAboutOpen(true)}>
                About {name}
              </ContextMenu.Item>
            </ContextMenu.Content>
          </ContextMenu.Portal>
        </ContextMenu.Root>

        {area !== null &&
          desk.open.map((app, depth) => {
            const isZoomed = zoomed.includes(app);
            const held = rects[app];
            const rect = isZoomed ? zoomedRect(area, dockHeight) : held === undefined ? openingRect(app, area, dockHeight) : keptInside(held, area);
            return (
              <DeskWindow
                key={app}
                app={app}
                title={title(app)}
                showTitle={WINDOWS[app].showTitle}
                tall={WINDOWS[app].tall}
                rect={rect}
                min={smallest(app, area)}
                depth={depth}
                isFront={app === front}
                isZoomed={isZoomed}
                isMinimised={desk.minimised.includes(app)}
                onFocus={() => app !== front && dispatch({ kind: "open", app })}
                onRect={(next) => setRects((all) => ({ ...all, [app]: next }))}
                onClose={() => closeApp(app)}
                onMinimise={() => dispatch({ kind: "minimise", app })}
                onZoom={() => toggleZoom(app)}
              >
                {body(app)}
              </DeskWindow>
            );
          })}

        {aboutOpen && (
          <AboutPanel name={name} level={level} status={status} phase={computerWords} recordedOn={recording?.recordedOn ?? null} onClose={() => setAboutOpen(false)} />
        )}
        <Notices notices={notices} />
        <Dock name={name} apps={dockApps} open={desk.open} base={dockBase} onOpen={openApp} />
      </div>
    </div>
  );
}
