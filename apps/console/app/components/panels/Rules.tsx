'use client';

import { Globe, LockKeyhole } from '@/app/components/icons';
import { useState } from 'react';

import { AppMark, type AppId } from '../Pictures';

type Choice = 'alone' | 'ask' | 'never';

const CHOICES: { id: Choice; label: string }[] = [
    { id: 'alone', label: 'Do it' },
    { id: 'ask', label: 'Ask me' },
    { id: 'never', label: 'Never' },
];

interface Row {
    id: string;
    app: AppId | null;
    name: string;
    note: string;
    start: Choice;
    fixed: boolean;
    then: Record<Choice, string>;
}

const ROWS: [Row, ...Row[]] = [
    {
        id: 'github',
        app: 'github',
        name: 'Reply on GitHub',
        note: 'On issues in repositories you list',
        start: 'ask',
        fixed: false,
        then: {
            alone: 'A new issue comes in at night. It replies, and you read the receipt in the morning.',
            ask: 'A new issue comes in at night. The draft waits for you, and nothing is sent.',
            never: 'A new issue comes in at night. It stays out of it, and a receipt says so.',
        },
    },
    {
        id: 'mail',
        app: 'gmail',
        name: 'Reply to a mail',
        note: 'To the sender, in the same thread',
        start: 'ask',
        fixed: true,
        then: {
            alone: '',
            ask: 'A reply to a mail always waits for your yes. No rule can change that.',
            never: '',
        },
    },
    {
        id: 'slack',
        app: 'slack',
        name: 'Post on Slack',
        note: 'As you, in a channel you named',
        start: 'never',
        fixed: false,
        then: {
            alone: 'Someone asks it to post for you. It posts, in that channel only.',
            ask: 'Someone asks it to post for you. The words wait for your yes.',
            never: 'Someone asks it to post for you. The request is turned away and leaves a receipt.',
        },
    },
    {
        id: 'people',
        app: null,
        name: 'Answer people who write',
        note: 'With facts you opened, nothing else',
        start: 'alone',
        fixed: false,
        then: {
            alone: 'A stranger asks what you work on. It answers from the facts you opened.',
            ask: 'A stranger asks what you work on. The answer waits for your yes.',
            never: 'A stranger asks what you work on. It says it cannot, and offers to take a note.',
        },
    },
];

/** The rules of the agent, working: each choice says what it would do with the next request. */
export function Rules() {
    const [choices, setChoices] = useState<Record<string, Choice>>(Object.fromEntries(ROWS.map((row) => [row.id, row.start])));
    const [last, setLast] = useState(ROWS[0].id);
    const shown = ROWS.find((row) => row.id === last) ?? ROWS[0];

    return (
        <div className="pn-rules">
            <ul className="pn-card">
                {ROWS.map((row) => (
                    <li key={row.id}>
                        {row.app === null ? (
                            <span className="pn-mark">
                                <Globe size={20} />
                            </span>
                        ) : (
                            <AppMark app={row.app} size={44} />
                        )}
                        <span className="pn-name">
                            <b>{row.name}</b>
                            <small>{row.note}</small>
                        </span>
                        {row.fixed ? (
                            <button type="button" className="pn-fixed" onClick={() => setLast(row.id)}>
                                <LockKeyhole size={14} /> Always asks you
                            </button>
                        ) : (
                            <span className="pn-seg" role="group" aria-label={row.name}>
                                {CHOICES.map((choice) => (
                                    <button
                                        key={choice.id}
                                        type="button"
                                        className={`pn-${choice.id}`}
                                        aria-pressed={choices[row.id] === choice.id}
                                        onClick={() => {
                                            setChoices({ ...choices, [row.id]: choice.id });
                                            setLast(row.id);
                                        }}
                                    >
                                        {choice.label}
                                    </button>
                                ))}
                            </span>
                        )}
                    </li>
                ))}
            </ul>
            <p className="pn-then" aria-live="polite">
                {shown.then[choices[shown.id] ?? shown.start]}
            </p>
        </div>
    );
}
