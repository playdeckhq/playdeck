'use client';

import { createContext, useContext, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';

import { ArrowUp, Check, X, type IconComponent } from '@/app/components/icons';

import type { AppId } from '../Pictures';
import { PEOPLE, navItem, type PageId, type PersonKey, type ToneName } from './data';

/** What the visitor decided on one item, for example "Sent to Dana". */
export interface Outcome {
    text: string;
    ok: boolean;
}

export interface ChatLine {
    mine: boolean;
    text: string;
}

// Everything the visitor does in the preview lives here, above the pages, so a decision made on one page shows on
// the others: accepting a meeting under "Needs you" also settles it in the calendar and writes a receipt.
export interface Ui {
    done: Record<string, Outcome>;
    /** The ids that were decided, in the order they were decided. Each one left a receipt. */
    order: string[];
    flags: Record<string, boolean>;
    picks: Record<string, string>;
    /** What was typed into each message box, by the box's name. */
    chats: Record<string, ChatLine[]>;
    /** Something decided for the owner. It leaves a receipt and a confirmation. */
    decide(id: string, text: string, ok?: boolean): void;
    /** A confirmation only: for a button whose work the preview does not do. */
    tell(text: string): void;
    flip(id: string): void;
    pick(group: string, value: string): void;
    /** Adds the visitor's line to a message box. `reply`, when given, follows it after a moment. */
    say(box: string, text: string, reply?: string): void;
    /** Opens another page of the preview, as a link in the app would. */
    open(page: PageId, picks?: Record<string, string>): void;
}

export const UiContext = createContext<Ui | null>(null);

export function useUi(): Ui {
    const ui = useContext(UiContext);
    if (ui === null) throw new Error('This part of the preview must be rendered inside AppPreview');
    return ui;
}

/** A portrait from /public/people. The app keeps faces small, so this never draws one above 40px. */
export function Face({ who, size = 36 }: { who: PersonKey; size?: 24 | 28 | 32 | 36 | 40 }) {
    return (
        <span className="ap-face" style={{ width: size, height: size }}>
            <img src={`/people/${PEOPLE[who].face}.svg`} alt="" width={size} height={size} loading="lazy" decoding="async" />
        </span>
    );
}

export function AppTile({ app, size = 36 }: { app: AppId; size?: number }) {
    const logo = Math.round(size * 0.56);
    return (
        <span className="ap-apptile" style={{ width: size, height: size }}>
            <img src={`/apps/${app}.svg`} alt="" width={logo} height={logo} loading="lazy" decoding="async" />
        </span>
    );
}

/** A page's icon as the app shows it: no tile, the icon on its own in its own colour, in a box of the given size. */
export function ToneTile({ tone, icon: Icon, size = 36 }: { tone: ToneName; icon: IconComponent; size?: number }) {
    const style: CSSProperties = { width: size, height: size };
    return (
        <span className={`ap-tile ap-tone--${tone}`} style={style}>
            <Icon size={Math.round(size * 0.84)} />
        </span>
    );
}

export type PillTone = 'plain' | 'ok' | 'wait' | 'stop' | 'quiet';

export function Pill({ tone = 'plain', children }: { tone?: PillTone; children: ReactNode }) {
    return <span className={`ap-pill ap-pill--${tone}`}>{children}</span>;
}

export type BtnKind = 'main' | 'quiet' | 'danger';

export function Btn({ kind = 'quiet', onPress, children }: { kind?: BtnKind; onPress: () => void; children: ReactNode }) {
    return (
        <button type="button" className={`ap-btn ap-btn--${kind}`} onClick={onPress}>
            {children}
        </button>
    );
}

/** A link inside the preview: violet and underlined, as in the app. */
export function LinkBtn({ onPress, children }: { onPress: () => void; children: ReactNode }) {
    return (
        <button type="button" className="ap-link" onClick={onPress}>
            {children}
        </button>
    );
}

/** The buttons of one decision until it is made, then what was decided. */
export function Decision({ id, children }: { id: string; children: ReactNode }) {
    const outcome = useUi().done[id];
    if (outcome === undefined) return <div className="ap-acts">{children}</div>;
    return (
        <p className={outcome.ok ? 'ap-did' : 'ap-did ap-did--no'}>
            {outcome.ok ? <Check size={14} /> : <X size={14} />}
            {outcome.text}
        </p>
    );
}

/** A checkbox that starts empty. */
export function Tick({ id, children }: { id: string; children: ReactNode }) {
    const ui = useUi();
    const on = ui.flags[id] === true;
    return (
        <button type="button" className={on ? 'ap-check is-on' : 'ap-check'} aria-pressed={on} onClick={() => ui.flip(id)}>
            <i>{on ? <Check size={11} /> : null}</i>
            <span>{children}</span>
        </button>
    );
}

/** An on and off switch. `startsOff` is its state before the visitor touches it. */
export function Switch({ id, label, startsOff = false }: { id: string; label: string; startsOff?: boolean }) {
    const ui = useUi();
    const on = (ui.flags[id] === true) === startsOff;
    return (
        <button
            type="button"
            role="switch"
            aria-checked={on}
            aria-label={label}
            className={on ? 'ap-switch' : 'ap-switch is-off'}
            onClick={() => ui.flip(id)}
        />
    );
}

export interface SegOption {
    value: string;
    label: string;
    count?: number;
}

/** The app's pill of choices. The first option is the one chosen until the visitor picks another. */
export function Seg({ group, options, wide = false }: { group: string; options: SegOption[]; wide?: boolean }) {
    const ui = useUi();
    const current = ui.picks[group] ?? options[0]?.value;
    return (
        <span className={wide ? 'ap-seg ap-seg--wide' : 'ap-seg'}>
            {options.map((option) => (
                <button
                    key={option.value}
                    type="button"
                    className={option.value === current ? 'is-on' : undefined}
                    aria-pressed={option.value === current}
                    onClick={() => ui.pick(group, option.value)}
                >
                    {option.label}
                    {option.count === undefined ? null : <i>{option.count}</i>}
                </button>
            ))}
        </span>
    );
}

/** The top of every page: the page's own tile, its name in the serif, and a grey line. */
export function PageHead({ page, note, children }: { page: PageId; note?: string; children?: ReactNode }) {
    const item = navItem(page);
    return (
        <header className="ap-head">
            <ToneTile tone={item.tone} icon={item.icon} size={40} />
            <div className="ap-head-words">
                <h3>{item.label}</h3>
                <p>{note ?? item.note}</p>
            </div>
            {children === undefined ? null : <div className="ap-head-acts">{children}</div>}
        </header>
    );
}

/** A heading in the serif with the number of things under it. */
export function Heading({ count, children }: { count?: number; children: ReactNode }) {
    return (
        <h4 className="ap-h">
            {children}
            {count === undefined ? null : <i>{count}</i>}
        </h4>
    );
}

/** The app's pale lilac panel. White rows go inside it. */
export function Panel({ title, note, className, children }: { title?: string; note?: string; className?: string; children?: ReactNode }) {
    return (
        <section className={className === undefined ? 'ap-panel' : `ap-panel ${className}`}>
            {title === undefined ? null : <h4 className="ap-h">{title}</h4>}
            {note === undefined ? null : <p className="ap-panel-note">{note}</p>}
            {children}
        </section>
    );
}

/**
 * A message box that really takes text. `today` draws it as the app's Today page does: the field ringed with the
 * three paints, the agent's dotted mark at its head, and a round Send beside it.
 */
export function ChatBox({ placeholder, onSend, today = false }: { placeholder: string; onSend: (text: string) => void; today?: boolean }) {
    const [text, setText] = useState('');

    function submit(event: FormEvent<HTMLFormElement>): void {
        event.preventDefault();
        const value = text.trim();
        if (value === '') return;
        onSend(value);
        setText('');
    }

    const input = (
        <input
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder={placeholder}
            aria-label={placeholder}
            maxLength={160}
        />
    );
    const send = (
        <button type="submit" className="ap-send" aria-label="Send" disabled={text.trim() === ''}>
            <ArrowUp size={today ? 18 : 16} />
        </button>
    );
    if (today) {
        return (
            <form className="ap-composer ap-composer--today" onSubmit={submit}>
                <label className="ap-composer-field">
                    <i className="ap-dotorb" aria-hidden="true" />
                    {input}
                </label>
                {send}
            </form>
        );
    }
    return (
        <form className="ap-composer" onSubmit={submit}>
            {input}
            {send}
        </form>
    );
}

/** A page of the app that the preview does not rebuild. It says so, and nothing on it pretends to work. */
export function InTheApp({ what }: { what: string }) {
    return (
        <div className="ap-inapp">
            <b>This page is in the app</b>
            <p>{what}</p>
        </div>
    );
}
