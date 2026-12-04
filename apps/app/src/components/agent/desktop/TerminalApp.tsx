"use client";

import { useEffect, useRef, useState } from "react";

import { resultWords, timeWords, type CommandRecord } from "@/lib/agent-console";
import type { TerminalRun } from "@/lib/agent-desktop";
import { TerminalSession } from "@/lib/agent-terminal";

interface TerminalProps {
  name: string;
  runs: TerminalRun[];
  /** Commands from before this visit, newest last. The computer keeps their fingerprint, never their text. */
  earlier: CommandRecord[];
  /** Runs a command the owner typed at the prompt. Null in a recording. */
  onRun: ((cmd: string) => void) | null;
  /** A turn of the agent is running. */
  busy: boolean;
}

// The colours of a dark terminal window. The sixteen named ones are the usual set, so a program's own colours
// look the way they do in any terminal. The background is the one desktop.css gives the terminal window's body.
const THEME = {
  background: "#19191b",
  foreground: "#e6e6e6",
  cursor: "#b4b4b4",
  cursorAccent: "#1c1c1e",
  selectionBackground: "rgba(120, 170, 255, 0.35)",
  black: "#1c1c1e",
  red: "#ff6b62",
  green: "#3ddc84",
  yellow: "#f5c451",
  blue: "#6aa9ff",
  magenta: "#d38cff",
  cyan: "#5fd4e6",
  white: "#d9d9d9",
  brightBlack: "#7d7d85",
  brightRed: "#ff8a82",
  brightGreen: "#6ee7a2",
  brightYellow: "#ffd86b",
  brightBlue: "#8fc1ff",
  brightMagenta: "#e2b0ff",
  brightCyan: "#8be4f1",
  brightWhite: "#ffffff",
};

// Milliseconds between the strokes of a command the agent types.
const TYPE_EVERY_MS = 14;

function banner(name: string, earlier: CommandRecord[]): string[] {
  const lines = [`${name}'s computer. Linux. Everything in /workspace is kept while it sleeps.`];
  const last = earlier[earlier.length - 1];
  if (last !== undefined) lines.push(`Last command ${timeWords(last.started_at)}: ${resultWords(last)}. Its text is not kept, only its fingerprint.`);
  return lines;
}

/**
 * A terminal on the agent's computer, drawn by a real terminal emulator. What the agent runs is typed out here,
 * and the owner can type a command at the prompt.
 */
export function TerminalApp({ name, runs, earlier, onRun, busy }: TerminalProps) {
  const host = useRef<HTMLDivElement>(null);
  const session = useRef<TerminalSession | null>(null);
  const [isReady, setReady] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // The emulator lives as long as the window; its handlers read the newest props from here.
  const latest = useRef({ onRun, busy, earlier, runs });
  useEffect(() => {
    latest.current = { onRun, busy, earlier, runs };
  });
  const takesKeys = onRun !== null;

  useEffect(() => {
    const box = host.current;
    if (box === null) return;
    let isGone = false;
    let close = () => {};
    // The emulator touches the page as soon as it loads, so it is loaded here and never on the server.
    Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")])
      .then(([xterm, fitting]) => {
        if (isGone) return;
        const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        const term = new xterm.Terminal({
          fontFamily: '"SF Mono", ui-monospace, Menlo, Monaco, "Cascadia Mono", "DejaVu Sans Mono", monospace',
          fontSize: 12,
          lineHeight: 1.25,
          cursorBlink: !still,
          cursorStyle: "block",
          cursorInactiveStyle: "outline",
          scrollback: 3000,
          disableStdin: !takesKeys,
          // Security: a program on the computer can print a link with any address behind it. None is opened from here.
          linkHandler: { activate: () => {} },
          theme: THEME,
        });
        const fit = new fitting.FitAddon();
        term.loadAddon(fit);
        term.open(box);
        fit.fit();

        const made = new TerminalSession(term, {
          name,
          onRun: takesKeys ? (cmd) => latest.current.onRun?.(cmd) : null,
          isBusy: () => latest.current.busy,
          typeEveryMs: still ? 0 : TYPE_EVERY_MS,
        });
        made.banner(banner(name, latest.current.earlier));
        // What ran before this window opened is on the screen from the start.
        made.sync(latest.current.runs);
        const keys = term.onData((data) => made.key(data));
        // A window that is put away has no size; fitting then would shrink the terminal to nothing.
        const watcher = new ResizeObserver(() => {
          if (box.clientWidth > 0 && box.clientHeight > 0) fit.fit();
        });
        watcher.observe(box);

        session.current = made;
        setReady(true);
        close = () => {
          watcher.disconnect();
          keys.dispose();
          made.dispose();
          term.dispose();
          session.current = null;
        };
      })
      .catch((cause: unknown) => {
        console.error("The terminal could not be started", cause);
        if (!isGone) setProblem("The terminal could not be started. Reload the page to try again.");
      });
    return () => {
      isGone = true;
      close();
    };
  }, [name, takesKeys]);

  useEffect(() => {
    if (isReady) session.current?.sync(runs);
  }, [isReady, runs]);

  useEffect(() => {
    if (isReady && !busy) session.current?.turnEnded();
  }, [isReady, busy]);

  return (
    <div className="dk-term">
      {problem !== null && <p className="dk-term-problem">{problem}</p>}
      <div className="dk-term-host" ref={host} />
    </div>
  );
}
