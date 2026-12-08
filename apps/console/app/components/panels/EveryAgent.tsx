'use client';

import { BookmarkPlus, Plug } from '@/app/components/icons';
import { useState } from 'react';

type Answer = 'waiting' | 'kept' | 'declined';

// What the coding agent hears back once the owner has answered the proposal on their own page.
const HEARD: Record<Answer, string> = {
    waiting: 'Sent. It waits for your yes.',
    kept: 'You kept it. It is a fact now.',
    declined: 'You said no. Nothing was kept.',
};

const STATE: Record<Answer, string> = {
    waiting: 'Waits for your yes',
    kept: 'Kept',
    declined: 'Not kept',
};

const TOLD: Record<Answer, string> = {
    waiting: 'Your agent heard you ask for a smaller pull request. Nothing is learned until you keep it.',
    kept: 'A fact about you now, with your coding agent as its source.',
    declined: 'Nothing about you changed.',
};

/** A coding agent at the agent's MCP door: it may ask about its owner, and what it learns waits for the owner's yes. */
export function EveryAgent() {
    const [answer, setAnswer] = useState<Answer>('waiting');

    return (
        <div className="pn-agent">
            <div className="pn-editor">
                <div className="pn-editor-top">
                    <span className="pn-editor-dots" aria-hidden="true">
                        <i />
                        <i />
                        <i />
                    </span>
                    <span>Your coding agent</span>
                    <em>
                        <Plug size={13} />
                        Playdeck over MCP
                    </em>
                </div>
                <div className="pn-editor-in">
                    <p className="pn-said">
                        <b>You</b>
                        Open a pull request for the cache fix.
                    </p>
                    <p className="pn-call">
                        <code>get_my_context</code>
                        How should pull requests look?
                    </p>
                    <p className="pn-heard">The why in the first line, and tests in the same pull request.</p>
                    <p className="pn-said">
                        <b>You</b>
                        Split it in two. It is too big to review.
                    </p>
                    <p className="pn-call">
                        <code>propose_fact</code>
                        prefers small pull requests
                    </p>
                    <p className="pn-heard">{HEARD[answer]}</p>
                </div>
            </div>

            <div className={`pn-proposal is-${answer}`}>
                <p className="pn-proposal-from">
                    <BookmarkPlus size={18} />
                    From your coding agent
                </p>
                <b>Prefers small pull requests</b>
                <em>{STATE[answer]}</em>
                <p className="pn-proposal-told" aria-live="polite">
                    {TOLD[answer]}
                </p>
                {answer === 'waiting' ? (
                    <div>
                        <button type="button" className="pn-yes" onClick={() => setAnswer('kept')}>
                            Keep
                        </button>
                        <button type="button" onClick={() => setAnswer('declined')}>
                            Not this
                        </button>
                    </div>
                ) : (
                    <div>
                        <button type="button" onClick={() => setAnswer('waiting')}>
                            Again
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
}
