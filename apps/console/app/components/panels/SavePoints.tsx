'use client';

import { Check, Fingerprint, RotateCcw } from '@/app/components/icons';
import { useRef, useState } from 'react';

type Kind = 'act' | 'nightly' | 'back';

interface SavePoint {
    id: string;
    what: string;
    when: string;
    /** The moment the agent starts again from, as the going-back line says it. */
    from: string;
    kind: Kind;
}

const POINTS: SavePoint[] = [
    { id: 'reply', what: 'Before: reply on acme/site#41', when: 'Today 10:02', from: '10:02', kind: 'act' },
    { id: 'nightly', what: 'Nightly', when: 'Today 03:00', from: '03:00', kind: 'nightly' },
    { id: 'back', what: 'Before going back to v3', when: 'Wed', from: 'Wednesday', kind: 'back' },
    { id: 'comment', what: 'Before: comment on tide#7', when: 'Tue', from: 'Tuesday', kind: 'act' },
];

// Idle, then a passkey touch for one point, then going back to it. Another point's Go back starts over from its own step.
type Step = { stage: 'idle' } | { stage: 'passkey' | 'going'; id: string };

/** The agent's save points, newest first. Going back to one takes a fresh passkey touch and saves the present first. */
export function SavePoints() {
    const [step, setStep] = useState<Step>({ stage: 'idle' });
    const trigger = useRef<HTMLButtonElement | null>(null);
    const target = step.stage === 'idle' ? null : (POINTS.find((point) => point.id === step.id) ?? null);
    const isGoing = step.stage === 'going' && target !== null;
    const targetIndex = target === null ? -1 : POINTS.indexOf(target);

    function close() {
        setStep({ stage: 'idle' });
        trigger.current?.focus();
    }

    return (
        <ol className="pn-saves">
            <li className="pn-save pn-save--now">
                <i className="pn-save-dot" aria-hidden="true" />
                <span className="pn-save-name">
                    <b>Now</b>
                    <small>Awake on its own computer</small>
                </span>
            </li>
            {isGoing ? (
                <li className="pn-save pn-save--back pn-save--new">
                    <i className="pn-save-dot" aria-hidden="true" />
                    <span className="pn-save-name">
                        <b>Before going back to {target.from}</b>
                        <small>Today, just now</small>
                    </span>
                </li>
            ) : null}
            {POINTS.map((point, index) => {
                const isOpen = target === point;
                const isAfter = isGoing && index < targetIndex;
                return (
                    <li key={point.id} className={`pn-save pn-save--${point.kind}${isAfter ? ' is-after' : ''}`}>
                        <i className="pn-save-dot" aria-hidden="true" />
                        <span className="pn-save-name">
                            <b>{point.what}</b>
                            <small>{point.when}</small>
                        </span>
                        <button
                            type="button"
                            className="pn-save-go"
                            aria-expanded={isOpen}
                            onClick={(event) => {
                                trigger.current = event.currentTarget;
                                setStep(isOpen ? { stage: 'idle' } : { stage: 'passkey', id: point.id });
                            }}
                        >
                            <RotateCcw size={15} />
                            Go back
                        </button>
                        {isOpen && step.stage === 'passkey' ? (
                            <div className="pn-save-step">
                                <button type="button" className="pn-passkey" autoFocus aria-describedby="pn-save-first" onClick={() => setStep({ stage: 'going', id: point.id })}>
                                    <Fingerprint size={20} />
                                    Touch your passkey to go back
                                </button>
                                <p className="pn-save-note">
                                    <small id="pn-save-first">The present is saved first.</small>
                                    <button type="button" className="pn-save-cancel" onClick={close}>
                                        Cancel
                                    </button>
                                </p>
                            </div>
                        ) : null}
                        {isOpen && isGoing ? (
                            <div className="pn-save-step pn-save-step--going">
                                <p id="pn-save-going">
                                    <Check size={17} />
                                    Going back. It starts again from {point.from}.
                                </p>
                                <button type="button" autoFocus aria-describedby="pn-save-going" onClick={close}>
                                    Reset
                                </button>
                            </div>
                        ) : null}
                    </li>
                );
            })}
        </ol>
    );
}
