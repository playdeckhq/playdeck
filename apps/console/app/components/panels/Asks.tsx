'use client';

import { BookmarkCheck, Check } from '@/app/components/icons';
import { useState } from 'react';

import { AppMark, Portrait } from '../Pictures';

type Outcome = 'waiting' | 'sent' | 'declined';

/** A draft as its owner meets it: the words, the owner's change to them, and what was learned from the change. */
export function Asks() {
    const [isChanged, setChanged] = useState(true);
    const [outcome, setOutcome] = useState<Outcome>('waiting');
    const hasLesson = isChanged && outcome !== 'declined';

    return (
        <div className="pn-asks">
            <div className="pn-phone">
                <div className="pn-phone-top">
                    <span>9:41</span>
                    <i />
                    <span>Needs you</span>
                </div>
                <div className="pn-phone-in">
                    <p className="pn-from">
                        <Portrait who="emma" size={38} />
                        <span>
                            <b>Emma Clarke</b>
                            <small>asks on GitHub: do you ship the kit to Norway?</small>
                        </span>
                        <AppMark app="github" size={30} />
                    </p>
                    <div className={`pn-draft ${outcome === 'declined' ? 'is-off' : ''}`}>
                        {isChanged ? (
                            <p>
                                <del>Thank you so much for the kind words!</del> Yes, the kit ships to Norway <del>and it takes</del> <ins>in</ins> about nine days.
                            </p>
                        ) : (
                            <p>Thank you so much for the kind words! Yes, the kit ships to Norway and it takes about nine days.</p>
                        )}
                    </div>
                    {outcome === 'waiting' ? (
                        <div className="pn-acts">
                            <button type="button" className="pn-yes" onClick={() => setOutcome('sent')}>
                                {isChanged ? 'Approve my version' : 'Approve'}
                            </button>
                            <button type="button" onClick={() => setChanged(!isChanged)}>
                                {isChanged ? 'Undo my change' : 'Change it'}
                            </button>
                            <button type="button" onClick={() => setOutcome('declined')}>
                                Decline
                            </button>
                        </div>
                    ) : (
                        <div className="pn-acts">
                            <p className="pn-outcome">
                                <Check size={16} /> {outcome === 'sent' ? 'Sent, and a receipt is kept' : 'Not sent, and a receipt is kept'}
                            </p>
                            <button type="button" onClick={() => setOutcome('waiting')}>
                                Again
                            </button>
                        </div>
                    )}
                    <p className="pn-why">Asked because your rule says ask</p>
                </div>
            </div>

            <div className={`pn-lesson ${hasLesson ? '' : 'is-off'}`} aria-live="polite">
                <BookmarkCheck size={20} />
                <b>{hasLesson ? 'Lesson kept' : 'No lesson this time'}</b>
                <p>{hasLesson ? 'On GitHub, skip the thanks and keep it short. The next draft starts from here.' : 'It learns from a draft you change. An untouched one only leaves a receipt.'}</p>
            </div>
        </div>
    );
}
