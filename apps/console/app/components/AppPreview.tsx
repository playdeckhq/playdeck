'use client';

import { useEffect, useMemo, useRef, useState, type ComponentType } from 'react';

import { Check, CircleCheck, RotateCcw, Search, X } from '@/app/components/icons';

import { Mark } from './Mark';
import { MEETING_REQUESTS, NAV, NAV_GROUPS, OWNER, QUEUE_ITEMS, type PageId } from './preview/data';
import { BringPage, CalendarPage, ConversationsPage, NeedsYouPage, NetworkPage, TeamsPage, TodayPage } from './preview/pages-agent';
import { CreatorsPage } from './preview/pages-creators';
import { LearnedPage, PlaybookPage, ReceiptsPage, SettingsPage, SpendingPage, VaultPage, YourAgentPage } from './preview/pages-you';
import { Face, ToneTile, UiContext, type ChatLine, type Outcome, type Ui } from './preview/ui';

const VIEWS: Record<PageId, ComponentType> = {
    today: TodayPage,
    needs: NeedsYouPage,
    conversations: ConversationsPage,
    calendar: CalendarPage,
    network: NetworkPage,
    creators: CreatorsPage,
    bring: BringPage,
    teams: TeamsPage,
    playbook: PlaybookPage,
    vault: VaultPage,
    spending: SpendingPage,
    agent: YourAgentPage,
    receipts: ReceiptsPage,
    learned: LearnedPage,
    settings: SettingsPage,
};

const FIRST_PAGE: PageId = 'today';

// The frame pins and tilts only where there is room for it and the visitor has not asked for less motion.
const PIN_QUERY = '(min-width: 1000px) and (min-height: 600px) and (prefers-reduced-motion: no-preference)';
/** The frame's own size. It is drawn at this size and scaled as one picture, so it looks the same on every screen. */
const FRAME_WIDTH = 1220;
const FRAME_HEIGHT = 720;
/** What a pinned frame leaves free above and below itself: the site's nav bar and a little air. */
const STAGE_MARGIN = 120;

const REPLY_DELAY_MS = 900;
/** How long a confirmation stays up. Matches the length of the `ap-toast` animation in preview.css. */
const TOAST_MS = 2600;

interface Toast {
    text: string;
    ok: boolean;
    receipt: boolean;
    /** Tells one confirmation from the next, so the newer one restarts the animation. */
    turn: number;
}

/**
 * The app, working in miniature: every page opens from the sidebar and every button, switch and box does what it
 * says, with the result showing on the other pages too. Nothing is sent anywhere. The owner and the people are made up.
 */
export function AppPreview() {
    const track = useRef<HTMLDivElement>(null);
    const timers = useRef<number[]>([]);
    const turns = useRef(0);
    const [page, setPage] = useState<PageId>(FIRST_PAGE);
    const [pinned, setPinned] = useState(false);
    const [query, setQuery] = useState('');
    const [done, setDone] = useState<Record<string, Outcome>>({});
    const [order, setOrder] = useState<string[]>([]);
    const [flags, setFlags] = useState<Record<string, boolean>>({});
    const [picks, setPicks] = useState<Record<string, string>>({});
    const [chats, setChats] = useState<Record<string, ChatLine[]>>({});
    const [toast, setToast] = useState<Toast | null>(null);

    useEffect(() => {
        const pending = timers.current;
        return () => pending.forEach((timer) => window.clearTimeout(timer));
    }, []);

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

        let frame = 0;
        const fit = (): void => {
            frame = 0;
            const byWidth = element.clientWidth / FRAME_WIDTH;
            // The pinned stage is one screen tall, so there the frame also has to fit the height.
            const byHeight = pinned ? (window.innerHeight - STAGE_MARGIN) / FRAME_HEIGHT : 1;
            element.style.setProperty('--fit', Math.min(1, byWidth, byHeight).toFixed(4));
        };
        // Setting --fit changes this element's own height. Doing that inside the observer's callback makes the
        // browser report a resize loop, so the write waits for the next frame.
        const schedule = (): void => {
            if (frame === 0) frame = requestAnimationFrame(fit);
        };
        const observer = new ResizeObserver(schedule);
        observer.observe(element);
        window.addEventListener('resize', schedule);
        fit();
        return () => {
            observer.disconnect();
            window.removeEventListener('resize', schedule);
            if (frame !== 0) cancelAnimationFrame(frame);
        };
    }, [pinned]);

    useEffect(() => {
        const element = track.current;
        if (element === null || !pinned) return;

        let frame = 0;
        const apply = (): void => {
            frame = 0;
            // 0 while the frame is still below the fold, 1 once its track reaches the top and it pins.
            const enter = Math.min(Math.max(1 - element.getBoundingClientRect().top / window.innerHeight, 0), 1);
            element.style.setProperty('--enter', enter.toFixed(3));
        };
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
    }, [pinned]);

    const ui = useMemo<Ui>(() => {
        const later = (run: () => void, ms: number): void => {
            timers.current.push(window.setTimeout(run, ms));
        };
        const confirm = (text: string, ok: boolean, receipt: boolean): void => {
            turns.current += 1;
            const turn = turns.current;
            setToast({ text, ok, receipt, turn });
            // A newer confirmation replaces this one, and then this timer must leave the newer one alone.
            later(() => setToast((current) => (current?.turn === turn ? null : current)), TOAST_MS);
        };
        return {
            done,
            order,
            flags,
            picks,
            chats,
            decide(id, text, ok = true) {
                setDone((current) => ({ ...current, [id]: { text, ok } }));
                setOrder((current) => (current.includes(id) ? current : [...current, id]));
                confirm(text, ok, true);
            },
            tell(text) {
                confirm(text, true, false);
            },
            flip(id) {
                setFlags((current) => ({ ...current, [id]: current[id] !== true }));
            },
            pick(group, value) {
                setPicks((current) => ({ ...current, [group]: value }));
            },
            say(box, text, reply) {
                const add = (line: ChatLine): void => setChats((current) => ({ ...current, [box]: [...(current[box] ?? []), line] }));
                add({ mine: true, text });
                if (reply !== undefined) later(() => add({ mine: false, text: reply }), REPLY_DELAY_MS);
            },
            open(next, more = {}) {
                setPicks((current) => ({ ...current, ...more }));
                setPage(next);
            },
        };
    }, [done, order, flags, picks, chats]);

    /** Puts the preview back as the visitor found it. Answers still on their way are dropped with it. */
    function startOver(): void {
        timers.current.forEach((timer) => window.clearTimeout(timer));
        timers.current = [];
        setDone({});
        setOrder([]);
        setFlags({});
        setPicks({});
        setChats({});
        setToast(null);
        setQuery('');
        setPage(FIRST_PAGE);
    }

    const wanted = query.trim().toLowerCase();
    const listed = NAV.filter((item) => item.label.toLowerCase().includes(wanted));

    function search(): void {
        const first = listed[0];
        if (wanted === '' || first === undefined) return;
        setPage(first.id);
        setQuery('');
    }

    const badges: Partial<Record<PageId, number>> = {
        needs: QUEUE_ITEMS.filter((item) => done[item.id] === undefined).length,
        calendar: MEETING_REQUESTS.filter((id) => done[id] === undefined).length,
    };
    const touched = order.length > 0 || Object.keys(flags).length > 0 || Object.keys(picks).length > 0 || Object.keys(chats).length > 0;
    const View = VIEWS[page];

    return (
        <UiContext.Provider value={ui}>
            <div ref={track} className={pinned ? 'ap-track is-pinned' : 'ap-track'}>
                <div className="ap-stage">
                    <div className="ap-fit">
                        <div className="ap" role="group" aria-label="The Playdeck app, in a working preview">
                            <p className="ap-note">
                                <span>
                                    <b>A preview with a made-up owner, {OWNER.name}.</b> Press anything: nothing here is sent or stored.
                                </span>
                                {touched ? (
                                    <button type="button" onClick={startOver}>
                                        <RotateCcw size={13} />
                                        Start over
                                    </button>
                                ) : null}
                            </p>
                            <nav className="ap-side" aria-label="App preview pages">
                                <p className="ap-brand">
                                    <Mark size={22} />
                                    playdeck
                                </p>
                                <form
                                    role="search"
                                    onSubmit={(event) => {
                                        event.preventDefault();
                                        search();
                                    }}
                                >
                                    <label className="ap-search">
                                        <Search size={14} />
                                        <input
                                            value={query}
                                            onChange={(event) => setQuery(event.target.value)}
                                            placeholder="Search"
                                            aria-label="Search the preview’s pages"
                                            maxLength={40}
                                        />
                                    </label>
                                </form>
                                {[...NAV_GROUPS, null].map((group) => {
                                    const items = listed.filter((item) => item.group === group);
                                    if (items.length === 0) return null;
                                    return (
                                        <div key={group ?? 'settings'} className="ap-group">
                                            {group === null ? null : <p>{group}</p>}
                                            <ul>
                                                {items.map((item) => {
                                                    const badge = badges[item.id] ?? 0;
                                                    return (
                                                        <li key={item.id}>
                                                            <button
                                                                type="button"
                                                                className={item.id === page ? 'ap-nav is-on' : 'ap-nav'}
                                                                aria-current={item.id === page ? 'page' : undefined}
                                                                onClick={() => setPage(item.id)}
                                                            >
                                                                <ToneTile tone={item.tone} icon={item.icon} size={24} />
                                                                <span>{item.label}</span>
                                                                {/* Keyed by its number, so the count pops each time it changes. */}
                                                                {badge === 0 ? null : <b key={badge}>{badge}</b>}
                                                            </button>
                                                        </li>
                                                    );
                                                })}
                                            </ul>
                                        </div>
                                    );
                                })}
                                {listed.length === 0 ? <p className="ap-side-none">No page with that name.</p> : null}
                                <div className="ap-me">
                                    <Face who="alex" size={32} />
                                    <span>
                                        <b>{OWNER.name}</b>
                                        <small>
                                            <CircleCheck size={12} />
                                            Verified owner
                                        </small>
                                    </span>
                                </div>
                            </nav>
                            <div className="ap-main" key={page}>
                                <View />
                            </div>
                            {toast === null ? null : (
                                <p className={toast.ok ? 'ap-toast' : 'ap-toast ap-toast--no'} key={toast.turn} role="status">
                                    {toast.ok ? <Check size={14} /> : <X size={14} />}
                                    {toast.text}
                                    {toast.receipt ? <small>Receipt written</small> : null}
                                </p>
                            )}
                        </div>
                    </div>
                    {/* On a small screen the frame's own sidebar is too small to tap, so the pages are also listed here. */}
                    <div className="ap-tabs">
                        {NAV.map((item) => (
                            <button
                                key={item.id}
                                type="button"
                                className={item.id === page ? 'is-on' : undefined}
                                aria-current={item.id === page ? 'page' : undefined}
                                onClick={() => setPage(item.id)}
                            >
                                {item.label}
                            </button>
                        ))}
                    </div>
                </div>
            </div>
        </UiContext.Provider>
    );
}
