import type { ReactNode } from 'react';

import type { BuildState } from '@/lib/product';

import { State } from '../State';

interface ArrowProps {
    /** What moves along the arrow. */
    label?: string;
    /** `flow` follows the reading direction: right on a wide screen, down once the boxes stack. */
    to?: 'flow' | 'down';
    /** `both` carries traffic each way. `blocked` ends in a bar: nothing gets through. */
    kind?: 'one' | 'both' | 'blocked';
}

/**
 * An arrow between two boxes. It is drawn pointing right and the stylesheet turns it, so the same drawing serves
 * a row on a wide screen and a column on a phone.
 */
export function Arrow({ label, to = 'flow', kind = 'one' }: ArrowProps) {
    return (
        <span className={`dg-arrow dg-arrow--${to}${kind === 'blocked' ? ' dg-arrow--blocked' : ''}`}>
            {label === undefined ? null : <span className="dg-arrow-label">{label}</span>}
            <svg viewBox="0 0 36 14" width="36" height="14" aria-hidden="true">
                {kind === 'both' ? <path d="M9 2.5 3 7l6 4.5" /> : null}
                <path d="M3 7h30" />
                {kind === 'blocked' ? <path d="M33 2v10" /> : <path d="M27 2.5 33 7l-6 4.5" />}
            </svg>
        </span>
    );
}

interface NodeProps {
    title: string;
    /** A standard or a code name that belongs to the title, such as CIS-8004. */
    code?: string;
    children?: ReactNode;
    tone?: 'plain' | 'mint' | 'sun' | 'coral' | 'sky' | 'ink';
    as?: 'div' | 'li';
}

/** One box of a diagram: a name in bold and, under it, what the thing does. */
export function Node({ title, code, children, tone = 'plain', as: Tag = 'div' }: NodeProps) {
    return (
        <Tag className={tone === 'plain' ? 'dg-node' : `dg-node dg-node--${tone}`}>
            <b>
                {title}
                {code === undefined ? null : <code>{code}</code>}
            </b>
            {children === undefined ? null : <span>{children}</span>}
        </Tag>
    );
}

export interface Note {
    title: string;
    /** A sample of what the note talks about, shown on a line of its own. */
    sample?: string;
    text: string;
}

/** Side notes to a diagram: the reasons behind its choices. */
export function Notes({ items }: { items: Note[] }) {
    return (
        <ul className="dg-notes">
            {items.map((item) => (
                <li key={item.title}>
                    <b>{item.title}</b>
                    {item.sample === undefined ? null : <code>{item.sample}</code>}
                    <span>{item.text}</span>
                </li>
            ))}
        </ul>
    );
}

interface DiagramProps {
    id: string;
    /** The two lines of the heading: the first plain, the second in the serif face, as on the home page. */
    title: [string, string];
    lead: string;
    /** Which parts of the drawing exist today, by state. Most of every drawing is still a design. */
    today: { state: BuildState; text: string }[];
    children: ReactNode;
}

/** A diagram with its heading above and, below, the line that says how much of it exists today. */
export function Diagram({ id, title, lead, today, children }: DiagramProps) {
    return (
        <section className="section dg-section" id={id}>
            <div className="container container--wide">
                <h2>
                    <span>{title[0]}</span>
                    <span className="serif">{title[1]}</span>
                </h2>
                <p className="lede">{lead}</p>
                <figure className="dg-figure">
                    <div className="dg">{children}</div>
                    <figcaption>
                        <ul className="dg-today">
                            {today.map((entry) => (
                                <li key={entry.state}>
                                    <State value={entry.state} />
                                    {entry.text}
                                </li>
                            ))}
                        </ul>
                    </figcaption>
                </figure>
            </div>
        </section>
    );
}
