'use client';

import { useEffect, useRef, type ReactNode } from 'react';

/** The drift is complete once the page has scrolled this share of the viewport height. */
const SCROLL_SPAN = 0.7;

/**
 * The apps and people around the hero. As the page scrolls they drift outward, blur and fade, each along its own
 * direction (set in CSS by its `drift-*` class). Only the progress value comes from script.
 */
export function HeroDrift({ children }: { children: ReactNode }) {
    const root = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const element = root.current;
        if (element === null) return;
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

        let frame = 0;
        const apply = (): void => {
            frame = 0;
            const progress = Math.min(Math.max(window.scrollY / (window.innerHeight * SCROLL_SPAN), 0), 1);
            element.style.setProperty('--drift', progress.toFixed(3));
        };
        // Scroll fires far more often than the screen repaints, so the work is done at most once per frame.
        const schedule = (): void => {
            if (frame === 0) frame = requestAnimationFrame(apply);
        };

        window.addEventListener('scroll', schedule, { passive: true });
        window.addEventListener('resize', schedule);
        apply();
        return () => {
            window.removeEventListener('scroll', schedule);
            window.removeEventListener('resize', schedule);
            if (frame !== 0) cancelAnimationFrame(frame);
        };
    }, []);

    return (
        <div ref={root} className="hero-floats" aria-hidden="true">
            {children}
        </div>
    );
}
