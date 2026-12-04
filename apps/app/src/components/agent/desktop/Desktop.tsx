"use client";

import { useCallback, useEffect, useReducer, useRef, useState, type Dispatch, type FormEvent } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ArrowUp, CalendarClock, Folder, Globe, Mail, Maximize2, Minimize2, Play, RotateCcw, ScrollText, SquareTerminal, X, type LucideIcon } from "lucide-react";

import {
  MODE_WORDS,
  computerPhase,
  getComputer,
  levelWords,
  type AgentLevel,
  type ComputerAnswer,
  type ComputerPhase,
} from "@/lib/agent-console";
import {
  APP_NAMES,
  DESK_APPS,
  EMPTY_DESK,
  deskReducer,
  type DeskAction,
  type DeskApp,
  type DeskRecording,
  type DeskState,
  type MailDraft,
} from "@/lib/agent-desktop";
import { decideApproval, streamTurn } from "@/lib/agent-stream";
import { messageOf } from "@/lib/concordium";

import { BrowserApp, FilesApp, MailApp, RecordApp, SchedulesApp, TerminalApp } from "./apps";
import { DeskWindow, type Offset } from "./DeskWindow";

interface DesktopProps {
  name: string;
  level: AgentLevel;
  userId: string;
  /** When set, the desktop plays this recording and asks the API for nothing. */
  recording?: DeskRecording;
}

const APP_ICONS: Record<DeskApp, LucideIcon> = {
  terminal: SquareTerminal,
  files: Folder,
  browser: Globe,
  mail: Mail,
  schedules: CalendarClock,
  record: ScrollText,
};

// Where each window opens, as shares of the desktop, so the layout holds at any size of it.
const FRAMES: Record<DeskApp, { left: string; top: string; width: string; height: string }> = {
  terminal: { left: "2%", top: "4%", width: "40%", height: "50%" },
  browser: { left: "38%", top: "2%", width: "42%", height: "60%" },
  files: { left: "5%", top: "46%", width: "40%", height: "50%" },
  mail: { left: "56%", top: "34%", width: "42%", height: "62%" },
  schedules: { left: "28%", top: "14%", width: "42%", height: "58%" },
  record: { left: "20%", top: "20%", width: "46%", height: "62%" },
};

const NO_OFFSETS: Record<DeskApp, Offset> = {
  terminal: { x: 0, y: 0 },
  files: { x: 0, y: 0 },
  browser: { x: 0, y: 0 },
  mail: { x: 0, y: 0 },
  schedules: { x: 0, y: 0 },
  record: { x: 0, y: 0 },
};

const PHASE_WORDS: Record<ComputerPhase, string> = {
  asleep: "Asleep",
  starting: "Waking up",
  awake: "Awake",
  stopping: "Going to sleep",
  off: "Off",
};

// What the agent is doing while a tool call is open, for the line beside the ask box.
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
};

/** How often the menu bar asks how the computer is. Asking never wakes it. */
const STATUS_EVERY_MS = 10_000;
// A recording plays at the pace it happened, except that no wait is longer than this.
const LONGEST_WAIT_MS = 1_200;
// In a recording only the apps the agent's own work opens are on the dock: the rest need a live agent to ask.
const RECORDED_APPS: readonly DeskApp[] = ["terminal", "files", "browser", "mail"];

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

/** The time on the agent's computer, which runs on UTC. Null until the first tick, so the server and the browser render the same. */
function useUtcClock(): string | null {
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
  return now === null ? null : `${new Date(now).toISOString().slice(11, 16)} UTC`;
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
    dispatch({ kind: "reset" });
    dispatch({ kind: "asked" });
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

/** The agent's own desktop: its apps on a dock, and windows that open as it works. */
export function Desktop({ name, level, userId, recording }: DesktopProps) {
  const live = recording === undefined;
  const [desk, dispatch] = useReducer(deskReducer, EMPTY_DESK);
  const [offsets, setOffsets] = useState(NO_OFFSETS);
  const [full, setFull] = useState(false);
  const [typed, setTyped] = useState("");
  const [deciding, setDeciding] = useState(false);
  // The reply the owner has put away; a new turn brings the next one back.
  const [putAway, setPutAway] = useState<string | null>(null);
  // Goes up after every answer and every decision, so the status and the open windows ask again.
  const [turn, setTurn] = useState(0);

  const conversation = useRef<string | null>(null);
  const sending = useRef<AbortController | null>(null);
  const computer = useComputer(live, turn);
  const clock = useUtcClock();
  const { playback, play } = useReplay(recording, dispatch);

  // Leaving the page ends a turn that is still streaming.
  useEffect(() => () => sending.current?.abort(), []);

  // Escape leaves the full screen, as it does everywhere else.
  useEffect(() => {
    if (!full) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setFull(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [full]);

  const ask = useCallback((message: string) => {
    // One turn at a time: the agent's computer is one machine.
    if (sending.current !== null) return;
    const controller = new AbortController();
    sending.current = controller;
    dispatch({ kind: "asked" });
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

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const message = typed.trim();
    if (message === "" || desk.busy) return;
    ask(message);
    setTyped("");
  };

  const status = computer?.status ?? null;
  const phase = status === null ? null : status.state === "stopped" ? "Paused by you" : PHASE_WORDS[computerPhase(status.computer)];
  const earlier = (computer?.sessions ?? []).slice(0, 5).reverse();
  const dockApps = live ? DESK_APPS : RECORDED_APPS;
  const askFn = live ? ask : null;

  const body = (app: DeskApp) => {
    switch (app) {
      case "terminal":
        return <TerminalApp name={name} runs={desk.runs} earlier={earlier} ask={askFn} busy={desk.busy} />;
      case "files":
        return <FilesApp name={name} files={desk.files} ask={askFn} busy={desk.busy} />;
      case "browser":
        return <BrowserApp name={name} browser={desk.browser} canTakeOver={live && level === "facts"} />;
      case "mail":
        return <MailApp name={name} drafts={desk.drafts} live={live} turn={turn} onDecide={live ? decide : null} deciding={deciding} />;
      case "schedules":
        return <SchedulesApp name={name} turn={turn} />;
      case "record":
        return <RecordApp userId={userId} turn={turn} />;
    }
  };

  const detail = (app: DeskApp): string | undefined => {
    if (app === "files") return desk.files.path;
    if (app === "browser") return desk.browser?.title || undefined;
    if (app === "terminal") return "/workspace";
    return undefined;
  };

  return (
    <div className={full ? "dk is-full" : "dk"} data-busy={desk.busy ? "yes" : "no"}>
      <header className="dk-menu">
        <b>{name}</b>
        {phase && <span className="dk-phase">{phase}</span>}
        {!live && <span className="dk-phase">Recording</span>}
        <span className="dk-menu-gap" />
        <span>{levelWords(level)}</span>
        {status && <span>{MODE_WORDS[status.mode].name}</span>}
        {clock && <time>{clock}</time>}
        <button type="button" onClick={() => setFull(!full)} aria-label={full ? "Leave the full screen" : "Fill the screen"} title={full ? "Leave the full screen" : "Fill the screen"}>
          {full ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
        </button>
      </header>

      <div className="dk-surface">
        {desk.open.length === 0 && (
          <p className="dk-hint">
            {live
              ? `This is ${name}'s desktop. Ask for a job below and its apps open as it works, or open one from the dock.`
              : `This is a recording of ${recording.agent}'s desktop. Press Play to watch it do one job.`}
          </p>
        )}
        {desk.open.map((app, depth) => {
          const Icon = APP_ICONS[app];
          return (
            <DeskWindow
              key={app}
              app={app}
              title={APP_NAMES[app]}
              detail={detail(app)}
              icon={<Icon size={14} />}
              frame={FRAMES[app]}
              offset={offsets[app]}
              depth={depth}
              isFront={depth === desk.open.length - 1}
              onFocus={() => dispatch({ kind: "open", app })}
              onMove={(offset) => setOffsets((held) => ({ ...held, [app]: offset }))}
              onClose={() => dispatch({ kind: "close", app })}
            >
              {body(app)}
            </DeskWindow>
          );
        })}
        {(desk.busy || desk.error !== null || (desk.said !== "" && desk.said !== putAway)) && (
          <div className="dk-said" aria-live="polite">
            {!desk.busy && (
              <button type="button" className="dk-said-close" onClick={() => setPutAway(desk.said)} aria-label="Put the reply away">
                <X size={13} />
              </button>
            )}
            {desk.busy && <p className="dk-working">{workingWords(desk)}</p>}
            {desk.said !== "" && (
              <div className="dk-said-text">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{desk.said}</ReactMarkdown>
              </div>
            )}
            {desk.error !== null && <p className="dk-problem">{desk.error}</p>}
          </div>
        )}
      </div>

      <footer className="dk-bottom">
        <nav className="dk-dock" aria-label={`${name}'s apps`}>
          {dockApps.map((app) => {
            const Icon = APP_ICONS[app];
            const isOpen = desk.open.includes(app);
            return (
              <button key={app} type="button" data-app={app} className={isOpen ? "is-open" : undefined} onClick={() => dispatch({ kind: "open", app })} title={APP_NAMES[app]}>
                <span className="dk-tile" aria-hidden="true">
                  <Icon size={18} />
                </span>
                <span className="dk-dock-name">{APP_NAMES[app]}</span>
              </button>
            );
          })}
        </nav>
        {live ? (
          <form className="dk-ask" onSubmit={submit}>
            <input
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              placeholder={`Ask ${name} to do something on its computer`}
              aria-label={`Ask ${name} to do something`}
              disabled={desk.busy}
            />
            <button type="submit" className="dk-send" disabled={desk.busy || typed.trim() === ""} aria-label="Send">
              <ArrowUp size={16} />
            </button>
          </form>
        ) : (
          <div className="dk-player">
            <p>
              <b>&ldquo;{recording.asked}&rdquo;</b>
              <span>
                Recorded on {recording.recordedOn} with {recording.agent}, the first agent. Nothing here is live
                {playback === "ended" ? ", and its owner said no to the mail afterwards, so it was never sent" : ""}.
              </span>
            </p>
            <button type="button" className="pd-btn pd-btn--primary" onClick={play} disabled={playback === "playing"}>
              {playback === "ended" ? <RotateCcw size={14} /> : <Play size={14} />}
              {playback === "ready" ? "Play" : playback === "playing" ? "Playing" : "Play again"}
            </button>
          </div>
        )}
      </footer>
    </div>
  );
}
