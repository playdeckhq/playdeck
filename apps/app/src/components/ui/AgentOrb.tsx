"use client";

import { ThinkingOrb, type OrbState } from "thinking-orbs";
import { usePageTheme } from "@/lib/page-theme";

/**
 * The orb's ink on each theme, written out because the orb paints a canvas and a canvas cannot read a variable
 * from the stylesheet. Both are the app's violet (`--v2-accent`) pushed towards full colour: the orb shades its
 * far dots towards the page's ground, so the accent itself comes out pale at this size.
 */
const INK = { light: "#5b2bb5", dark: "#cfa8ff" } as const;

/** Dot size against the orb's own: a little bolder, so the mark holds its own beside 14px text. */
const BOLDER = 1.3;

/** What the agent is doing, in the app's words, and the orb movement that shows it. */
const MOVEMENT = { waiting: "breathing", listening: "listening", working: "working" } as const satisfies Record<
  string,
  OrbState
>;

export type AgentDoing = keyof typeof MOVEMENT;

/**
 * The agent's own mark: a small orb of moving dots in the app's colour. How it moves says what the agent is
 * doing. A picture only, so whatever holds it carries the name that is read out.
 */
export function AgentOrb({ doing, size = 32 }: { doing: AgentDoing; size?: 20 | 32 }) {
  const theme = usePageTheme();
  return (
    <ThinkingOrb
      state={MOVEMENT[doing]}
      size={size}
      theme={theme}
      color={INK[theme]}
      dotSize={BOLDER}
      aria-hidden="true"
    />
  );
}
