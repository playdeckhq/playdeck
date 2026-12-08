'use client';

import { useState } from 'react';

import { MENTIONS, RANKED, TOP, compact } from '../preview/creators-data';

const SHOWN = RANKED.slice(0, 3);

const REPLY_TO = MENTIONS.find((mention) => mention.draftReply !== undefined);

type Answer = 'open' | 'sent' | 'skipped';

/** Three scored creators and one drafted reply, from the same made-up sample as the preview's Creators page. */
export function Creators() {
    const [picked, setPicked] = useState(TOP.creator.id);
    const [answer, setAnswer] = useState<Answer>('open');
    const chosen = SHOWN.find((each) => each.creator.id === picked) ?? TOP;

    return (
        <div className="pn-creators">
            <ul className="pn-card">
                {SHOWN.map((each) => (
                    <li key={each.creator.id}>
                        <button type="button" className={each === chosen ? 'pn-cr-row is-on' : 'pn-cr-row'} onClick={() => setPicked(each.creator.id)} aria-pressed={each === chosen}>
                            <img src={`/avatars/agent-${each.creator.avatar}.webp`} alt="" width={44} height={44} loading="lazy" decoding="async" />
                            <span className="pn-name">
                                <b>{each.creator.name}</b>
                                <small>
                                    {each.creator.topic}, {compact(each.creator.followers)} followers
                                </small>
                            </span>
                            <span className="pn-cr-score">{each.total}</span>
                        </button>
                    </li>
                ))}
            </ul>
            <p className="pn-cr-why" aria-live="polite">
                {chosen.parts
                    .slice(0, 3)
                    .map((part) => part.why)
                    .join('. ')}
                .
            </p>
            {REPLY_TO === undefined ? null : (
                <div className="pn-offer">
                    <b>{answer === 'sent' ? 'Reply sent' : answer === 'skipped' ? 'Left alone' : `${REPLY_TO.author} mentioned you`}</b>
                    <p>{answer === 'open' ? `Draft reply: ${REPLY_TO.draftReply}` : answer === 'sent' ? 'You said yes, so it went out, and a receipt says so.' : 'Nothing was sent. The draft stays until you decide.'}</p>
                    <div>
                        {answer === 'open' ? (
                            <>
                                <button type="button" className="pn-yes" onClick={() => setAnswer('sent')}>
                                    Send reply
                                </button>
                                <button type="button" onClick={() => setAnswer('skipped')}>
                                    Not now
                                </button>
                            </>
                        ) : (
                            <button type="button" onClick={() => setAnswer('open')}>
                                Again
                            </button>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}
