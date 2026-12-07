import Image from "next/image";

/** The picture's own size in pixels; the page's CSS decides how large it is drawn. */
const SIDE = 720;

/** The scenes drawn for pages with nothing on them yet: the owner in grey, their agent as a glowing double. */
export type FigureScene =
  | "conversations"
  | "needs-you"
  | "receipts"
  | "calendar"
  | "network"
  | "teams"
  | "learned"
  | "bring";

/** Every scene is drawn 3:2 and saved at this size. */
const SCENE_WIDTH = 960;
const SCENE_HEIGHT = 640;

/**
 * The figure from the sign-in page, the agent at its own computer, or with a scene, the picture made for one page:
 * the owner and their agent doing what that page is for. Shown where a page has nothing on it yet, so the first
 * thing a new owner sees there is the agent rather than a blank. A picture only, never a control.
 */
export function AgentFigure({ className = "", scene }: { className?: string; scene?: FigureScene }) {
  return (
    <Image
      className={`agent-figure${scene ? " agent-figure--scene" : ""} ${className}`.trim()}
      src={scene ? `/empty/${scene}.webp` : "/signin/agent.webp"}
      alt=""
      width={scene ? SCENE_WIDTH : SIDE}
      height={scene ? SCENE_HEIGHT : SIDE}
      // Served as the file it is: the pictures are already small, and the sign-in page loads the same figure.
      unoptimized
      aria-hidden="true"
    />
  );
}
