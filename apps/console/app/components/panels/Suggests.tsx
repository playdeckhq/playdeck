'use client';

import { Check } from '@/app/components/icons';
import { useState } from 'react';

const CHOICES = [
    { what: 'Reply to Emma on GitHub', when: 'Approved on Monday' },
    { what: 'Reply to Emma on GitHub', when: 'Approved on Tuesday' },
    { what: 'Reply to Emma on GitHub', when: 'Approved on Thursday' },
];

type Answer = 'open' | 'accepted' | 'asking';

const REPLY: Record<Answer, string> = {
    open: 'Replies to Emma on GitHub go out without asking. Everyone else still waits for you.',
    accepted: 'Kept as your rule. Take it back on the Rules page whenever you like.',
    asking: 'Nothing changed. It goes on asking you each time.',
};

/** Three equal answers become an offer. The offer is all it is: the rule exists only once its owner accepts it. */
export function Suggests() {
    const [answer, setAnswer] = useState<Answer>('open');

    return (
        <div className="pn-suggests">
            <ul>
                {CHOICES.map((choice) => (
                    <li key={choice.when}>
                        <span className="pn-tick-box">
                            <Check size={17} strokeWidth={3} />
                        </span>
                        <span>
                            <b>{choice.what}</b>
                            <small>{choice.when}</small>
                        </span>
                    </li>
                ))}
            </ul>
            <span className="pn-brace" aria-hidden="true" />
            <div className="pn-offer">
                <b>{answer === 'accepted' ? 'It is a rule now' : answer === 'asking' ? 'Still asking' : 'Make it a rule?'}</b>
                <p aria-live="polite">{REPLY[answer]}</p>
                {answer === 'open' ? (
                    <div>
                        <button type="button" className="pn-yes" onClick={() => setAnswer('accepted')}>
                            Accept
                        </button>
                        <button type="button" onClick={() => setAnswer('asking')}>
                            Keep asking
                        </button>
                    </div>
                ) : (
                    <div>
                        <button type="button" onClick={() => setAnswer('open')}>
                            Again
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
}
