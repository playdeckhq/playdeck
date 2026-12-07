import { Activity, CalendarClock, Compass, Folder, Mail, MessageCircle, Terminal, type IconComponent } from "@/components/ui/icons";

import type { DeskApp } from "@/lib/agent-desktop";

const GLYPHS: Record<DeskApp, IconComponent> = {
  chat: MessageCircle,
  terminal: Terminal,
  files: Folder,
  browser: Compass,
  mail: Mail,
  schedules: CalendarClock,
  record: Activity,
};

// A glyph drawn as a solid shape reads better than its outline on a small coloured tile.
const SOLID: ReadonlySet<DeskApp> = new Set<DeskApp>(["chat", "files"]);

/** An app's icon: a rounded tile in the app's own colours (set in desktop.css by `data-app`) with its glyph. */
export function AppIcon({ app, size }: { app: DeskApp; size: number }) {
  const Glyph = GLYPHS[app];
  return (
    <span className="dk-icon" data-app={app} style={{ width: size, height: size }} aria-hidden="true">
      <Glyph size={Math.round(size * 0.56)} strokeWidth={size < 24 ? 2.4 : 2} fill={SOLID.has(app) ? "currentColor" : "none"} />
    </span>
  );
}
