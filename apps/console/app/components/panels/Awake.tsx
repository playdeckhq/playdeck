'use client';

import { useState } from 'react';

interface NightEvent {
    at: string;
    what: string;
    how: string;
}

const NIGHT: [NightEvent, ...NightEvent[]] = [
    { at: '22:14', what: 'Answered on GitHub', how: 'Your rule allows it' },
    { at: '23:40', what: 'Took a note', how: 'From a visitor, for you' },
    { at: '01:05', what: 'Turned a post away', how: 'Your rule says never' },
    { at: '04:20', what: 'Drafted a reply', how: 'Waits for you' },
    { at: '06:48', what: 'Drafted another', how: 'Waits for you' },
];

const MIDDLE = 110;
const RING = 92;

const minutesOf = (at: string) => Number(at.slice(0, 2)) * 60 + Number(at.slice(3));

// Midnight is at the top and the day runs clockwise, so the night is the arc over the top of the dial.
function spot(minutes: number, radius: number) {
    const angle = (minutes / 1440) * 2 * Math.PI - Math.PI / 2;
    return { x: MIDDLE + radius * Math.cos(angle), y: MIDDLE + radius * Math.sin(angle) };
}

function arc(from: string, to: string, radius: number) {
    const start = spot(minutesOf(from), radius);
    const end = spot(minutesOf(to), radius);
    return `M ${start.x} ${start.y} A ${radius} ${radius} 0 0 1 ${end.x} ${end.y}`;
}

/** One night of the replica on a dial of 24 hours, with the same night as a list beside it. */
export function Awake() {
    const [chosen, setChosen] = useState('04:20');
    const now = NIGHT.find((event) => event.at === chosen) ?? NIGHT[0];
    const hand = spot(minutesOf(now.at), RING - 22);

    return (
        <div className="pn-awake">
            <svg viewBox="0 0 220 220" aria-hidden="true">
                <circle className="pn-dial" cx={MIDDLE} cy={MIDDLE} r={RING} />
                <path className="pn-night" d={arc('23:00', '07:00', RING)} />
                {Array.from({ length: 24 }, (_, hour) => {
                    const outer = spot(hour * 60, RING - 9);
                    const inner = spot(hour * 60, RING - (hour % 6 === 0 ? 18 : 13));
                    return <line key={hour} className="pn-tick" x1={outer.x} y1={outer.y} x2={inner.x} y2={inner.y} />;
                })}
                <line className="pn-hand" x1={MIDDLE} y1={MIDDLE} x2={hand.x} y2={hand.y} />
                {NIGHT.map((event) => {
                    const { x, y } = spot(minutesOf(event.at), RING);
                    return <circle key={event.at} className={event === now ? 'pn-dot is-now' : 'pn-dot'} cx={x} cy={y} r={event === now ? 8 : 5.5} />;
                })}
                <text x={MIDDLE} y={MIDDLE + 34}>
                    {now.at}
                </text>
            </svg>
            <ul>
                {NIGHT.map((event) => (
                    <li key={event.at}>
                        <button type="button" aria-pressed={event === now} onClick={() => setChosen(event.at)} onPointerEnter={() => setChosen(event.at)}>
                            <time>{event.at}</time>
                            <span>
                                <b>{event.what}</b>
                                <small>{event.how}</small>
                            </span>
                        </button>
                    </li>
                ))}
            </ul>
        </div>
    );
}
