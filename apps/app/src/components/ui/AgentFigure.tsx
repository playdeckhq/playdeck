import Image from "next/image";

/** The picture's own size in pixels; the page's CSS decides how large it is drawn. */
const SIDE = 720;

/**
 * The figure from the sign-in page: the agent at its own computer. Shown where a page has nothing on it yet, so
 * the first thing a new owner sees there is the agent rather than a blank. A picture only, never a control.
 */
export function AgentFigure({ className = "" }: { className?: string }) {
  return (
    <Image
      className={`agent-figure ${className}`.trim()}
      src="/signin/agent.webp"
      alt=""
      width={SIDE}
      height={SIDE}
      // Served as the file it is: the picture is already small, and the sign-in page loads the same file.
      unoptimized
      aria-hidden="true"
    />
  );
}
