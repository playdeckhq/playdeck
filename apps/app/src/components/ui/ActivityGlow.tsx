"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { VoiceBeam, voiceDefaults } from "voice-glow";
import { createActivityMeter } from "@/lib/activity-level";
import { usePageTheme } from "@/lib/page-theme";

/**
 * The glow's own shape is drawn for a box about 350px wide and the chat box is about twice that. The band is
 * widened rather than scaled, because scaling would also make it taller than a one-line box.
 */
const WIDEN = 1.7;

/**
 * How tall the band may stand, as a share of the glow's own height. In a one-line box the full height reaches
 * the middle of the letters; at this share its top stays about level with the foot of the text.
 */
const LOWER = 0.7;

/** How much of the band shows while nothing is happening, 0 to 1: enough to read as a band, not as stray dots. */
const AT_REST = 0.4;

/**
 * How tall the band grows at full level, as a multiple of its resting height. The glow's own figure for a light
 * page (1.8) lifts the pixels into the line of text in a one-line box, where they make the words hard to read.
 */
const RISE = 1.05;

/**
 * A band of coloured pixels along the foot of the box it is placed in. It rises while the owner types in that box
 * or moves the pointer, and settles when they stop. A picture only: it takes no clicks and is not read out.
 *
 * It fills its parent and sits behind the parent's content, so the parent has to be positioned and has to keep
 * its own layers to itself (`isolation: isolate`).
 */
export function ActivityGlow({ className = "" }: { className?: string }) {
  const theme = usePageTheme();
  const [meter] = useState(createActivityMeter);
  const layer = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const box = layer.current?.parentElement;
    let last: { x: number; y: number } | null = null;
    const onMove = (event: PointerEvent) => {
      if (last) meter.moved(Math.hypot(event.clientX - last.x, event.clientY - last.y), performance.now());
      last = { x: event.clientX, y: event.clientY };
    };
    const onInput = () => meter.typed(performance.now());
    window.addEventListener("pointermove", onMove, { passive: true });
    box?.addEventListener("input", onInput);
    return () => {
      window.removeEventListener("pointermove", onMove);
      box?.removeEventListener("input", onInput);
    };
  }, [meter]);

  // A getter, not a number: the glow samples it once a frame, so nothing here re-renders while the level moves.
  const level = useCallback(() => meter.read(performance.now()), [meter]);

  return (
    <VoiceBeam
      ref={layer}
      className={`activity-glow ${className}`.trim()}
      look="dither"
      theme={theme}
      level={level}
      idle={AT_REST}
      reach={RISE}
      glowWidth={voiceDefaults.glowWidth * WIDEN}
      lobeSpacing={voiceDefaults.lobeSpacing * WIDEN}
      rangeWidth={voiceDefaults.rangeWidth * WIDEN}
      glowHeight={voiceDefaults.glowHeight * LOWER}
      rangeHeight={voiceDefaults.rangeHeight * LOWER}
      // The pointer never reaches this layer (it lies behind the box's content), so its pull on the pixels is off.
      pixelMagnet={0}
      aria-hidden="true"
    >
      <span className="activity-glow-fill" />
    </VoiceBeam>
  );
}
