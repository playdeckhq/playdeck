/** How far a dot sits from the middle of its grid, in dots: the ripple reaches the outer rings later. */
function ringOf(index: number, side: number): number {
  const middle = (side - 1) / 2;
  return Math.round(Math.hypot(Math.floor(index / side) - middle, (index % side) - middle));
}

interface DotGridProps {
  /** Three a side for a line or a button at work, five a side for a page that waits. */
  side?: 3 | 5;
  className?: string;
}

/**
 * The app's one mark for "at work": a small grid of dots. Three a side, a lit dot runs round its rim. Five a side,
 * light ripples out from its middle. The words beside it say what is being done, so the grid itself is not read out.
 */
export function DotGrid({ side = 3, className }: DotGridProps) {
  const classes = className ? `dot-grid dot-grid-${side} ${className}` : `dot-grid dot-grid-${side}`;
  return (
    <span className={classes} aria-hidden="true">
      {Array.from({ length: side * side }, (_, index) => (
        <i key={index} className={`ring-${ringOf(index, side)}`} />
      ))}
    </span>
  );
}

/** A page or a pane that waits for what it shows: the ripple grid over the words for what is being fetched. */
export function PageWait({ label }: { label: string }) {
  return (
    <div className="page-wait" role="status">
      <DotGrid side={5} />
      <b>{label}</b>
    </div>
  );
}

/**
 * A small part of a page that waits: the dot grid beside the words. It takes the class of the plain line it stands
 * in for, so it keeps that line's place, size and colour.
 */
export function WaitLine({ label, className }: { label: string; className?: string }) {
  return (
    <p className={className ? `wait-line ${className}` : "wait-line"} role="status">
      <DotGrid />
      {label}
    </p>
  );
}
