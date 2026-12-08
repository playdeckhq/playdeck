"use client";

import Link from "next/link";
import { Menubar } from "radix-ui";
import { Check, ChevronRight, Globe, Maximize2, Minimize2, Play, ShieldCheck } from "@/components/ui/icons";

import { Monogram } from "@/components/ui";
import { MODE_WORDS, NETWORK_MODES, isNetworkMode, levelWords, type AgentLevel, type ComputerStatus, type NetworkMode } from "@/lib/agent-console";
import { APP_NAMES, type DeskApp } from "@/lib/agent-desktop";

export interface MenuActions {
  about: () => void;
  open: (app: DeskApp) => void;
  close: (app: DeskApp) => void;
  minimise: (app: DeskApp) => void;
  zoom: (app: DeskApp) => void;
  fill: () => void;
  mode: (mode: NetworkMode) => void;
  save: () => void;
  sleep: () => void;
}

interface MenuBarProps {
  name: string;
  /** False while the desktop plays a recording: nothing that changes the real computer can be chosen. */
  live: boolean;
  /** Set when the desktop shows a recording: where its playing is, and the press that plays it. */
  replay: { state: "ready" | "playing" | "ended"; play: () => void } | null;
  level: AgentLevel;
  front: DeskApp | null;
  /** Open apps, back to front. */
  open: readonly DeskApp[];
  full: boolean;
  status: ComputerStatus | null;
  /** How the computer is, in a word or two, or what the agent is working on. */
  phase: string | null;
  /** A turn of the agent is running: the dot by the phase says so. */
  isWorking: boolean;
  clock: string | null;
  /** Menus are drawn inside this element, so they take the desktop's own colours. */
  container: HTMLElement | null;
  actions: MenuActions;
}

function Menu({ label, strong, container, children }: { label: React.ReactNode; strong?: boolean; container: HTMLElement | null; children: React.ReactNode }) {
  return (
    <Menubar.Menu>
      <Menubar.Trigger className={strong ? "dk-menu-item is-strong" : "dk-menu-item"}>{label}</Menubar.Trigger>
      <Menubar.Portal container={container}>
        <Menubar.Content className="dk-pop" align="start" sideOffset={4} alignOffset={-2}>
          {children}
        </Menubar.Content>
      </Menubar.Portal>
    </Menubar.Menu>
  );
}

/** The bar across the top of the agent's desktop: its menus on the left, how the computer is on the right. */
export function MenuBar({ name, live, replay, level, front, open, full, status, phase, isWorking, clock, container, actions }: MenuBarProps) {
  const frontName = front === null ? name : APP_NAMES[front];
  const mode = status?.mode ?? null;

  return (
    <header className="dk-menubar">
      <Menubar.Root className="dk-menus" aria-label={`${name}'s menus`}>
        <Menu container={container} label={<Monogram size="xs" />}>
          <Menubar.Item className="dk-pop-item" onSelect={actions.about}>
            About {name}
          </Menubar.Item>
          <Menubar.Separator className="dk-pop-line" />
          <Menubar.Sub>
            <Menubar.SubTrigger className="dk-pop-item" disabled={!live || mode === null}>
              Network
              <ChevronRight size={12} className="dk-pop-more" aria-hidden />
            </Menubar.SubTrigger>
            <Menubar.Portal container={container}>
              <Menubar.SubContent className="dk-pop" sideOffset={2} alignOffset={-5}>
                <Menubar.RadioGroup
                  value={mode ?? ""}
                  onValueChange={(value) => {
                    if (isNetworkMode(value)) actions.mode(value);
                  }}
                >
                  {NETWORK_MODES.map((item) => (
                    // Only an owner who proved a fact may open the whole web; the API refuses it for anyone else.
                    <Menubar.RadioItem key={item} value={item} className="dk-pop-item dk-pop-item--check" disabled={item === "open" && level !== "facts"} title={MODE_WORDS[item].meaning}>
                      <span className="dk-pop-check">
                        <Menubar.ItemIndicator>
                          <Check size={12} strokeWidth={3} aria-hidden />
                        </Menubar.ItemIndicator>
                      </span>
                      {MODE_WORDS[item].name}
                    </Menubar.RadioItem>
                  ))}
                </Menubar.RadioGroup>
              </Menubar.SubContent>
            </Menubar.Portal>
          </Menubar.Sub>
          <Menubar.Item className="dk-pop-item" disabled={!live} onSelect={actions.save}>
            Save the Workspace Now
          </Menubar.Item>
          <Menubar.Item className="dk-pop-item" disabled={!live} onSelect={actions.sleep}>
            Sleep
          </Menubar.Item>
          <Menubar.Separator className="dk-pop-line" />
          <Menubar.Item className="dk-pop-item" asChild>
            <Link href="/dashboard/agent/computer">Computer Settings…</Link>
          </Menubar.Item>
        </Menu>

        <Menu container={container} strong label={frontName}>
          <Menubar.Item className="dk-pop-item" disabled={front === null} onSelect={() => front !== null && actions.minimise(front)}>
            Hide {frontName}
          </Menubar.Item>
          <Menubar.Item className="dk-pop-item" disabled={front === null} onSelect={() => front !== null && actions.close(front)}>
            Quit {frontName}
          </Menubar.Item>
        </Menu>

        <Menu container={container} label="File">
          <Menubar.Item className="dk-pop-item" onSelect={() => actions.open("chat")}>
            New Message to {name}
          </Menubar.Item>
          <Menubar.Item className="dk-pop-item" onSelect={() => actions.open("files")}>
            Open Workspace
          </Menubar.Item>
          <Menubar.Item className="dk-pop-item" onSelect={() => actions.open("terminal")}>
            New Terminal Window
          </Menubar.Item>
          <Menubar.Separator className="dk-pop-line" />
          <Menubar.Item className="dk-pop-item" disabled={front === null} onSelect={() => front !== null && actions.close(front)}>
            Close Window
          </Menubar.Item>
        </Menu>

        <Menu container={container} label="View">
          <Menubar.Item className="dk-pop-item" onSelect={actions.fill}>
            {full ? "Leave Full Screen" : "Enter Full Screen"}
          </Menubar.Item>
        </Menu>

        <Menu container={container} label="Window">
          <Menubar.Item className="dk-pop-item" disabled={front === null} onSelect={() => front !== null && actions.minimise(front)}>
            Minimise
          </Menubar.Item>
          <Menubar.Item className="dk-pop-item" disabled={front === null} onSelect={() => front !== null && actions.zoom(front)}>
            Zoom
          </Menubar.Item>
          {open.length > 0 && <Menubar.Separator className="dk-pop-line" />}
          {[...open].reverse().map((app) => (
            <Menubar.Item key={app} className="dk-pop-item dk-pop-item--check" onSelect={() => actions.open(app)}>
              <span className="dk-pop-check">{app === front && <Check size={12} strokeWidth={3} aria-hidden />}</span>
              {APP_NAMES[app]}
            </Menubar.Item>
          ))}
        </Menu>
      </Menubar.Root>

      <div className="dk-status">
        {replay !== null && (
          <button type="button" className="dk-status-rec" onClick={replay.play} disabled={replay.state === "playing"}>
            {replay.state !== "playing" && <Play size={10} fill="currentColor" aria-hidden />}
            {replay.state === "playing" ? "Playing a recording" : replay.state === "ended" ? "Play the recording again" : "Play the recording"}
          </button>
        )}
        {phase && (
          <span className="dk-status-phase" data-working={isWorking ? "yes" : "no"}>
            {phase}
          </span>
        )}
        {mode !== null && (
          <span title={MODE_WORDS[mode].meaning}>
            <Globe size={13} aria-hidden />
            {MODE_WORDS[mode].name}
          </span>
        )}
        <span className="dk-status-level">
          <ShieldCheck size={13} aria-hidden />
          {levelWords(level)}
        </span>
        {clock && <time>{clock}</time>}
        <button type="button" className="dk-status-btn" onClick={actions.fill} aria-label={full ? "Leave the full screen" : "Fill the screen"} title={full ? "Leave the full screen" : "Fill the screen"}>
          {full ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
        </button>
      </div>
    </header>
  );
}
