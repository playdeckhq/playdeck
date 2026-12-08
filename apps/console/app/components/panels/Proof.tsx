'use client';

import { Power } from '@/app/components/icons';
import { useState } from 'react';

import { BODY_PARTS, reaches, type BodyPart, type ProofLevel } from '../../../lib/agent-body';
import type { BuildState } from '../../../lib/product';

interface Told {
    name: string;
    text: string;
    state: BuildState;
}

const LEVELS: { id: ProofLevel; name: string; did: string; told: Told }[] = [
    {
        id: 'none',
        name: 'Nothing proved',
        did: 'Just looking',
        told: {
            name: 'Nothing proved',
            text: 'No agent yet. Anyone can try the demo, but there is no name, page, mailbox or computer until a person stands behind it.',
            state: 'Live',
        },
    },
    {
        id: 'verified',
        name: 'Verified owner',
        did: 'A Concordium account, proved once',
        told: {
            name: 'Verified owner',
            text: 'You prove a Concordium account once and register the agent. It gets a name and page, a mailbox that receives, schedules, chat channels and a computer that reaches package sites only. The first agent, alex.playdeck.co, started at this level; its owner is a test account of ours.',
            state: 'Live',
        },
    },
    {
        id: 'facts',
        name: 'Facts proved',
        did: 'Adult, by zero-knowledge proof',
        told: {
            name: 'Facts proved',
            text: 'You also prove a fact about yourself, such as being an adult. Concordium confirms the fact and the document stays with you. Now the agent may send mail you approved, use the open web and a browser, and hold a wallet with a budget. alex.playdeck.co was refused these parts until its owner proved a fact on 4 Dec. Mail out, the open web and the browser have run for it since; its wallet has not.',
            state: 'Live',
        },
    },
];

const OFF: Told = {
    name: 'Switched off',
    text: 'You revoke the agent on Concordium, or press Stop now in the app. Its computer is destroyed, its mail is refused, its channels and its page say it is switched off, and the gate turns every caller away. The revoke on chain is live. Stop now ran on the live agent on 4 Dec: it was paused, refused a command and was resumed. A revoke has not been run on a live agent.',
    state: 'In build',
};

const NEEDS: Record<BodyPart['needs'], string> = {
    verified: 'It needs a verified owner.',
    facts: 'It needs facts proved.',
};

const STATE_CLASS: Record<BuildState, string> = { Live: 'live', 'In build': 'build', Designed: 'designed' };

/**
 * Power follows proof, as a switchboard: the level the owner has proved on one side, the parts of the agent's body
 * on the other, each lit when that level opens it, and one switch that turns all of it off.
 */
export function Proof() {
    const [level, setLevel] = useState<ProofLevel>('verified');
    const [isOff, setOff] = useState(false);
    const [partId, setPartId] = useState<string | null>(null);

    const isLit = (part: BodyPart) => !isOff && reaches(level, part.needs);
    const part = BODY_PARTS.find((item) => item.id === partId);
    const levelTold = LEVELS.find((item) => item.id === level)?.told ?? OFF;

    let told: Told = isOff ? OFF : levelTold;
    if (part !== undefined) {
        const waits = isOff ? 'It is switched off.' : isLit(part) ? '' : NEEDS[part.needs];
        told = { name: part.name, text: [waits, part.does, part.step ?? ''].filter((piece) => piece !== '').join(' '), state: part.state };
    }

    const chooseLevel = (id: ProofLevel) => {
        setLevel(id);
        setOff(false);
        setPartId(null);
    };
    const toggleOff = () => {
        setOff(!isOff);
        setPartId(null);
    };

    return (
        <div className="pn-proof">
            <div className={isOff ? 'pn-board is-off' : 'pn-board'}>
                <div className="pn-levels">
                    <p id="pn-levels-label">What you proved</p>
                    <ul aria-labelledby="pn-levels-label">
                        {LEVELS.map((item) => (
                            <li key={item.id}>
                                <button type="button" className="pn-level" aria-pressed={!isOff && item.id === level} onClick={() => chooseLevel(item.id)}>
                                    <i aria-hidden="true" />
                                    <span>
                                        <b>{item.name}</b>
                                        <small>{item.did}</small>
                                    </span>
                                </button>
                            </li>
                        ))}
                    </ul>
                    <button type="button" className="pn-kill" aria-pressed={isOff} onClick={toggleOff}>
                        <Power size={22} strokeWidth={2.8} aria-hidden />
                        <span>
                            <b>{isOff ? 'Switched off' : 'Switch it off'}</b>
                            <small>One transaction on Concordium</small>
                        </span>
                    </button>
                </div>

                <div className="pn-body">
                    <p id="pn-body-label">What the agent may do</p>
                    <ul className="pn-lamps" aria-labelledby="pn-body-label">
                        {BODY_PARTS.map((item, index) => (
                            <li key={item.id}>
                                <button
                                    type="button"
                                    className={isLit(item) ? 'pn-lamp is-lit' : 'pn-lamp'}
                                    style={{ transitionDelay: `${index * 18}ms` }}
                                    aria-pressed={item.id === partId}
                                    onClick={() => setPartId(item.id)}
                                >
                                    <i aria-hidden="true" />
                                    <b>{item.name}</b>
                                    <small>{item.address}</small>
                                    <span className="sr-only">{isLit(item) ? 'Open at this level' : 'Closed at this level'}</span>
                                </button>
                            </li>
                        ))}
                    </ul>
                </div>
            </div>

            <div className="pn-told pn-told--light" aria-live="polite">
                <b>{told.name}</b>
                <p>{told.text}</p>
                <em className={`pn-state pn-state--${STATE_CLASS[told.state]}`}>{told.state}</em>
            </div>
        </div>
    );
}
