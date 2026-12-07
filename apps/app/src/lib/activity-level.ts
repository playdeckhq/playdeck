/** How long a burst of activity takes to fall to half, in milliseconds: the glow settles soon after the hands stop. */
export const HALF_LIFE_MS = 420;

/** What one keystroke adds. Ordinary typing, about five keys a second, then holds the level near 0.8. */
const KEY_PULSE = 0.22;

/** How far the pointer has to travel to add a full level, in pixels. */
const TRAVEL_FOR_FULL_PX = 700;

/** The most a moving pointer alone can raise the level, so typing always reads stronger than the mouse. */
export const POINTER_CEILING = 0.6;

/**
 * The longest step counted from one pointer event, in pixels. A longer one is the pointer coming back into the
 * window somewhere else, not a movement.
 */
const LONGEST_STEP_PX = 120;

export interface ActivityMeter {
  /** A key was pressed. */
  typed(at: number): void;
  /** The pointer moved this many pixels. */
  moved(distance: number, at: number): void;
  /** The level at a moment, from 0 (nothing happening) to 1. */
  read(at: number): number;
}

/**
 * Turns what the owner is doing (keys pressed, the pointer moving) into one level that fades by itself.
 * Every time is in milliseconds on the caller's clock. The meter reads no clock of its own, so it gives the same
 * answer for the same calls.
 */
export function createActivityMeter(): ActivityMeter {
  let level = 0;
  let since = 0;

  const read = (at: number): number => level * 0.5 ** (Math.max(0, at - since) / HALF_LIFE_MS);

  const raise = (amount: number, ceiling: number, at: number): void => {
    const current = read(at);
    // A lower ceiling must not pull down a level that a stronger kind of activity has already set.
    level = Math.max(current, Math.min(ceiling, current + amount));
    since = at;
  };

  return {
    typed: (at) => raise(KEY_PULSE, 1, at),
    moved: (distance, at) => raise(Math.min(distance, LONGEST_STEP_PX) / TRAVEL_FOR_FULL_PX, POINTER_CEILING, at),
    read,
  };
}
