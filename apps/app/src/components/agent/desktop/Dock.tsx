"use client";

import { useRef } from "react";
import { motion, useMotionValue, useReducedMotion, useSpring, useTransform, type MotionValue } from "motion/react";

import { APP_NAMES, type DeskApp } from "@/lib/agent-desktop";

import { AppIcon } from "./AppIcon";

interface DockProps {
  name: string;
  apps: readonly DeskApp[];
  open: readonly DeskApp[];
  /** Icons are this many pixels wide at rest. */
  base: number;
  onOpen: (app: DeskApp) => void;
}

// How far from the pointer, in pixels, an icon still grows, and how much the one under it grows.
const REACH_PX = 110;
const GROWTH = 1.45;

interface DockIconProps {
  app: DeskApp;
  isOpen: boolean;
  base: number;
  /** The pointer's x on the page while it is over the dock; Infinity while it is not. */
  pointerX: MotionValue<number>;
  onOpen: () => void;
}

function DockIcon({ app, isOpen, base, pointerX, onOpen }: DockIconProps) {
  const button = useRef<HTMLButtonElement>(null);
  const still = useReducedMotion();
  const distance = useTransform(pointerX, (x) => {
    const box = button.current?.getBoundingClientRect();
    return box === undefined ? Infinity : x - box.left - box.width / 2;
  });
  const wanted = useTransform(distance, [-REACH_PX, 0, REACH_PX], [base, base * GROWTH, base]);
  const size = useSpring(wanted, { mass: 0.1, stiffness: 190, damping: 15 });

  return (
    <motion.button
      ref={button}
      type="button"
      className={isOpen ? "dk-dock-item is-open" : "dk-dock-item"}
      style={still ? { width: base, height: base } : { width: size, height: size }}
      onClick={onOpen}
      aria-label={isOpen ? `${APP_NAMES[app]}, open` : `Open ${APP_NAMES[app]}`}
    >
      <span className="dk-dock-tip" aria-hidden="true">
        {APP_NAMES[app]}
      </span>
      {/* Remounted when the app opens, so the icon jumps once each time it is started. */}
      <span key={isOpen ? "open" : "closed"} className={isOpen ? "dk-dock-icon is-starting" : "dk-dock-icon"}>
        <AppIcon app={app} size={base} />
      </span>
    </motion.button>
  );
}

/** The dock: every app the agent has, with a dot under the ones that are open. Icons grow under the pointer. */
export function Dock({ name, apps, open, base, onOpen }: DockProps) {
  const pointerX = useMotionValue(Infinity);
  return (
    <nav
      className="dk-dock"
      style={{ height: base + 14 }}
      aria-label={`${name}'s apps`}
      onMouseMove={(event) => pointerX.set(event.clientX)}
      onMouseLeave={() => pointerX.set(Infinity)}
    >
      {apps.map((app) => (
        <DockIcon key={app} app={app} isOpen={open.includes(app)} base={base} pointerX={pointerX} onOpen={() => onOpen(app)} />
      ))}
    </nav>
  );
}
