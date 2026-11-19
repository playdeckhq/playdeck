import type { CSSProperties } from 'react';

import { Diagram, Notes, type Note } from './parts';

// The lanes, left to right. A step names its lane by position in this list.
const LANES = ['You', 'Google', 'The sealed vault', 'The vault’s disk', 'Concordium'];

interface Step {
    /** Position in LANES of where the step happens. */
    at: number;
    /** Position in LANES of who the step reaches, when it crosses to another lane. */
    to?: number;
    /** The exchange runs both ways. */
    both?: boolean;
    text: string;
}

const STEPS: Step[] = [
    { at: 0, to: 2, text: 'Click Connect Gmail. Choose what to allow: read, send.' },
    { at: 2, to: 1, text: 'The vault sends you to Google with exactly those permissions.' },
    { at: 1, text: 'You approve, on Google’s own page.' },
    { at: 1, to: 2, text: 'Google sends a one-time code to the vault’s address.' },
    { at: 2, to: 1, both: true, text: 'The vault swaps the code for your tokens, server to server.' },
    { at: 2, to: 3, text: 'It saves the tokens encrypted. The key stays in the chip.' },
    { at: 0, to: 4, text: 'You sign the consent in your wallet: app, permissions, rules.' },
    { at: 4, text: 'The consent receipt, a hash, goes on chain.' },
    { at: 0, text: 'Connected. You get a link to the receipt.' },
];

const NOTES: Note[] = [
    {
        title: 'What a developer finds in the database',
        sample: '9f3a c1e0 77b2 04dd 5a19 …',
        text: 'Only ciphertext. No key, no shell on the machine, no secrets in the logs.',
    },
    {
        title: 'Why the code goes to the vault',
        text: 'Google returns the code to an address that ends inside the vault, where HTTPS is terminated. Nothing in between can read it.',
    },
    {
        title: 'Permissions stay small',
        text: 'Read and send only. No delete, no settings. Add or remove a permission later and a new receipt is written.',
    },
];

function Head() {
    return (
        <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
            <path d="M5 2.5 11 7l-6 4.5" />
        </svg>
    );
}

/** The line from a step to the lane it reaches. It runs from the edge of the step's lane to the middle of the other. */
function Reach({ step }: { step: Step }) {
    if (step.to === undefined) return null;
    const right = step.to > step.at;
    const span = Math.abs(step.to - step.at);
    // Grid columns count from 1. To the right the line starts in the lane after the step's own; to the left it
    // starts in the lane it reaches.
    const from = right ? step.at + 2 : step.to + 1;
    return (
        <span className={`dg-reach dg-reach--${right ? 'right' : 'left'}`} style={{ '--from': from, '--span': span } as CSSProperties}>
            {step.both === true ? (
                <span className="dg-reach-back">
                    <Head />
                </span>
            ) : null}
            <span className="dg-reach-head">
                <Head />
            </span>
        </span>
    );
}

/** Connecting one app, with Gmail as the example: where the token travels, and where it never goes. */
export function ConnectApp() {
    return (
        <Diagram
            id="connecting-an-app"
            title={['Connecting an app,', 'with Gmail as the example.']}
            lead="Read from top to bottom. The token goes from Google straight into the vault. Our ordinary servers and your browser never hold it."
            today={[{ state: 'Designed', text: 'Every step. No app connects through the vault yet.' }]}
        >
            <div className="dg-swim">
                <div className="dg-lanes" aria-hidden="true">
                    {LANES.map((lane, index) => (
                        <span key={lane} className={`dg-lane dg-lane--${index + 1}`}>
                            <b>{lane}</b>
                        </span>
                    ))}
                </div>
                <ol>
                    {STEPS.map((step, index) => (
                        <li key={step.text} style={{ '--lane': step.at + 1 } as CSSProperties}>
                            <div className="dg-swim-card">
                                <span className="dg-num" aria-hidden="true">
                                    {index + 1}
                                </span>
                                <b className="dg-swim-who">{LANES[step.at]}</b>
                                <p>{step.text}</p>
                            </div>
                            <Reach step={step} />
                        </li>
                    ))}
                </ol>
            </div>
            <Notes items={NOTES} />
        </Diagram>
    );
}
