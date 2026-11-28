'use client';

import { useEffect, useRef, useState } from 'react';

/** On wide screens with motion allowed the frame holds still for a short stretch of scrolling, so it can be used. */
const PIN_QUERY = '(min-width: 1000px) and (min-height: 600px) and (prefers-reduced-motion: no-preference)';

// The replica's pages are drawn once, at this size, and scaled down as a whole to fit the screen. They look the same
// on a phone as on a desktop, only smaller, the way a screenshot would. `.rp` in globals.css has the same numbers.
const FRAME_WIDTH = 1360;
const FRAME_HEIGHT = 800;
/** What the pinned stage keeps free around the frame: the site header above it and some air above and below. */
const STAGE_MARGIN = 120;

/** One page of the replica, as its own sidebar names it. */
interface ReplicaPage {
    label: string;
    current: boolean;
}

/** The buttons of the replica's sidebar: the pages it has, in its order. */
function navOf(inside: Document): HTMLButtonElement[] {
    return [...inside.querySelectorAll<HTMLButtonElement>('#nav .nav-item')];
}

/**
 * The replica's own pages, running in a frame: the same files its Sprite serves (public/replica, copied by
 * scripts/sync-replica.mjs), with a made-up owner. Every page opens from the sidebar and every button does what it
 * does on a real replica, in this tab only. The model's answers were recorded from the live demo.
 */
export function ReplicaPreview() {
    const track = useRef<HTMLDivElement>(null);
    const frame = useRef<HTMLIFrameElement>(null);
    const [pinned, setPinned] = useState(false);
    const [inside, setInside] = useState<Document | null>(null);
    const [pages, setPages] = useState<ReplicaPage[]>([]);

    useEffect(() => {
        const media = window.matchMedia(PIN_QUERY);
        const sync = (): void => setPinned(media.matches);
        sync();
        media.addEventListener('change', sync);
        return () => media.removeEventListener('change', sync);
    }, []);

    useEffect(() => {
        const element = track.current;
        if (element === null) return;

        let waiting = 0;
        const fit = (): void => {
            waiting = 0;
            const byWidth = element.clientWidth / FRAME_WIDTH;
            // The pinned stage is one screen tall, so there the frame also has to fit the height.
            const byHeight = pinned ? (window.innerHeight - STAGE_MARGIN) / FRAME_HEIGHT : 1;
            element.style.setProperty('--fit', Math.min(1, byWidth, byHeight).toFixed(4));
        };
        // Setting --fit changes this element's own height. Doing that inside the observer's callback makes the
        // browser report a resize loop, so the write waits for the next frame.
        const schedule = (): void => {
            if (waiting === 0) waiting = requestAnimationFrame(fit);
        };
        const observer = new ResizeObserver(schedule);
        observer.observe(element);
        window.addEventListener('resize', schedule);
        fit();
        return () => {
            observer.disconnect();
            window.removeEventListener('resize', schedule);
            if (waiting !== 0) cancelAnimationFrame(waiting);
        };
    }, [pinned]);

    useEffect(() => {
        const element = track.current;
        if (element === null || !pinned) return;

        let waiting = 0;
        const apply = (): void => {
            waiting = 0;
            // 0 while the frame is still below the fold, 1 once its track reaches the top and it pins.
            const enter = Math.min(Math.max(1 - element.getBoundingClientRect().top / window.innerHeight, 0), 1);
            element.style.setProperty('--enter', enter.toFixed(3));
        };
        const schedule = (): void => {
            if (waiting === 0) waiting = requestAnimationFrame(apply);
        };
        window.addEventListener('scroll', schedule, { passive: true });
        window.addEventListener('resize', schedule);
        apply();
        return () => {
            window.removeEventListener('scroll', schedule);
            window.removeEventListener('resize', schedule);
            if (waiting !== 0) cancelAnimationFrame(waiting);
        };
    }, [pinned]);

    // The frame can finish loading before React attaches onLoad, so a frame that is already drawn is taken here.
    useEffect(() => {
        const loaded = frame.current?.contentDocument;
        if (loaded?.readyState === 'complete' && loaded.getElementById('nav') !== null) setInside(loaded);
    }, []);

    // The list under the frame on small screens is read from the replica's own sidebar, so it never names a page the
    // replica does not have. The replica redraws its sidebar on every change, which is when this reads it again.
    useEffect(() => {
        if (inside === null) return;
        const nav = inside.getElementById('nav');
        if (nav === null) return;
        const read = (): void => {
            setPages(
                navOf(inside).map((item) => ({
                    label: item.querySelector('.nav-label')?.textContent ?? '',
                    current: item.getAttribute('aria-current') === 'page',
                }))
            );
        };
        const observer = new MutationObserver(read);
        observer.observe(nav, { childList: true });
        read();
        return () => observer.disconnect();
    }, [inside]);

    function open(position: number): void {
        if (inside === null) return;
        navOf(inside)[position]?.click();
    }

    return (
        <div ref={track} className={pinned ? 'ap-track ap-track--replica is-pinned' : 'ap-track ap-track--replica'}>
            <div className="ap-stage">
                <div className="ap-fit">
                    <div className="rp">
                        <iframe
                            ref={frame}
                            src="/replica/"
                            title="The Playdeck replica's pages, with a made-up owner"
                            width={FRAME_WIDTH}
                            height={FRAME_HEIGHT}
                            loading="lazy"
                            onLoad={(event) => setInside(event.currentTarget.contentDocument)}
                        />
                    </div>
                </div>
                {/* On a small screen the frame's own sidebar is too small to tap, so the pages are also listed here. */}
                <div className="ap-tabs">
                    {pages.map((page, position) => (
                        <button
                            key={page.label}
                            type="button"
                            className={page.current ? 'is-on' : undefined}
                            aria-current={page.current ? 'page' : undefined}
                            onClick={() => open(position)}
                        >
                            {page.label}
                        </button>
                    ))}
                </div>
            </div>
        </div>
    );
}
