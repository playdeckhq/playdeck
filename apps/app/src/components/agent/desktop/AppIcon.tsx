import type { DeskApp } from "@/lib/agent-desktop";

/** An app's icon: our own painted tile for each app (public/desktop/icons), the same picture in the dock and notices. */
export function AppIcon({ app, size }: { app: DeskApp; size: number }) {
  return (
    <img
      className="dk-icon"
      data-app={app}
      src={`/desktop/icons/${app}.webp`}
      alt=""
      width={size}
      height={size}
      draggable={false}
      aria-hidden="true"
    />
  );
}
