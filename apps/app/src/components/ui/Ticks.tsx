// More ticks than this would be slivers in the widths the app draws them at.
const MOST_TICKS = 24;

interface TicksProps {
  /** How many of the things are done. */
  done: number;
  /** How many things there are in all. */
  total: number;
  /** True while the job is still going: the tick after the done ones is the one at work. */
  isRunning?: boolean;
  className?: string;
}

/**
 * How far a job has come, as a row of ticks: one per thing while they fit, else MOST_TICKS filled by the share done.
 * The words beside it carry the numbers, so the row itself is not read out.
 */
export function Ticks({ done, total, isRunning = false, className }: TicksProps) {
  const count = total > 0 ? Math.min(total, MOST_TICKS) : MOST_TICKS;
  const share = total > 0 ? Math.min(Math.max(done / total, 0), 1) : 0;
  // A rounded share must not say "nothing yet" once something is done, nor "all done" before the last thing is.
  const rounded = Math.round(share * count);
  const filled = share === 0 ? 0 : share === 1 ? count : Math.min(Math.max(rounded, 1), count - 1);
  return (
    <span className={className ? `ticks ${className}` : "ticks"} aria-hidden="true">
      {Array.from({ length: count }, (_, at) => (
        <i key={at} className={at < filled ? "is-done" : at === filled && isRunning ? "is-now" : undefined} />
      ))}
    </span>
  );
}
