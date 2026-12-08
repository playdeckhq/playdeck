'use client';

import { MessageCircle, RefreshCw } from '@/app/components/icons';
import { useState } from 'react';

import { Portrait } from '../Pictures';

/** One save point's self, and how many facts its owner had made public by then. */
const SELVES = [
    { label: 'You, today', facts: 14 },
    { label: 'You on 26 Nov', facts: 9 },
    { label: 'You on 25 Nov', facts: 3 },
    { label: 'You on 24 Nov', facts: 0 },
] as const;

interface Question {
    ask: string;
    /** One answer per self, in the order of SELVES. */
    answers: [string, string, string, string];
}

const QUESTIONS: [Question, ...Question[]] = [
    {
        ask: 'What do you work on?',
        answers: [
            'Tide, an app I build in the open on GitHub. This week, its first release for phones.',
            'Tide, an app I build in the open on GitHub.',
            'Something on GitHub called Tide.',
            'I did not know yet.',
        ],
    },
    {
        ask: 'Where do you live?',
        answers: [
            'I don’t know. You never made that public, so no save point has it.',
            'I don’t know. You never made that public.',
            'I don’t know. You never made that public.',
            'I don’t know. Nothing was public yet.',
        ],
    },
];

/** Its past selves at one table: the same question, answered from the facts that were public at each save point. */
export function FamilyDinner() {
    const [at, setAt] = useState(0);
    const question = QUESTIONS[at] ?? QUESTIONS[0];

    return (
        <div className="pn-dinner">
            <div className="pn-dinner-top">
                <p className="pn-dinner-ask">
                    <MessageCircle size={17} />
                    {question.ask}
                </p>
                <button type="button" onClick={() => setAt((at + 1) % QUESTIONS.length)}>
                    <RefreshCw size={15} />
                    Ask again
                </button>
            </div>
            <ul aria-live="polite">
                {SELVES.map((self, index) => (
                    <li key={self.label} className={`pn-self pn-self--${index}`}>
                        <span className="pn-self-head">
                            <Portrait who="ava" size={34} />
                            <span>
                                <b>{self.label}</b>
                                <small>{self.facts === 0 ? 'No public facts' : `${self.facts} public facts`}</small>
                            </span>
                        </span>
                        <p key={question.ask}>{question.answers[index]}</p>
                    </li>
                ))}
            </ul>
        </div>
    );
}
