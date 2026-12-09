import type { DeskApp } from "@/lib/agent-desktop";

// Workflows and Market came after the painted set and are drawn as vectors in the same tile style.
const ICON_FILE: Readonly<Record<DeskApp, string>> = {
  chat: "chat.webp",
  terminal: "terminal.webp",
  files: "files.webp",
  browser: "browser.webp",
  mail: "mail.webp",
  schedules: "schedules.webp",
  workflows: "workflows.svg",
  market: "market.svg",
  record: "record.webp",
};

/** An app's icon: our own painted tile for each app (public/desktop/icons), the same picture in the dock and notices. */
export function AppIcon({ app, size }: { app: DeskApp; size: number }) {
  return (
    <img
      className="dk-icon"
      data-app={app}
      src={`/desktop/icons/${ICON_FILE[app]}`}
      alt=""
      width={size}
      height={size}
      draggable={false}
      aria-hidden="true"
    />
  );
}
