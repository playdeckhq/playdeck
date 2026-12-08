'use client';

import { Check, Circle } from '@/app/components/icons';
import { useState } from 'react';

interface Weight {
    name: string;
    text: string;
}

const CAN_CHECK: [Weight, ...Weight[]] = [
    { name: 'The vault’s code', text: 'Which code runs inside the vault, from the proof the hardware gives, on the verify page.' },
    { name: 'Your receipts', text: 'That none was changed later: each carries the hash of the one before it, so a changed one breaks every hash after it.' },
    { name: 'Its rules', text: 'How your rules are checked: in plain code outside the model, and the code is public.' },
    { name: 'What a visitor hears', text: 'Only the facts you opened, on its public page, and no tools but leaving a note.' },
];

const STILL_TRUST: Weight[] = [
    { name: 'The chip maker', text: 'Sealed hardware has been broken by physical attacks before.' },
    { name: 'Google', text: 'It holds your mail whatever we do.' },
    { name: 'The model', text: 'To propose well. Rules and limits contain its mistakes, they do not prevent them.' },
    { name: 'Us', text: 'With your app tokens, your rules and the signing key. They are on our server today, encrypted with a key it holds, and our server can ask the vault to open your memory when the agent needs it.' },
    { name: 'The model service', text: 'It receives what it needs for each answer.' },
];

/** The honest split for the home page, on a pair of scales. The same statements stand on the security page as a list. */
export function Trust() {
    const [chosen, setChosen] = useState<Weight>(CAN_CHECK[0]);
    const block = (weight: Weight, isCheck: boolean) => (
        <li key={weight.name}>
            <button type="button" aria-pressed={weight === chosen} onClick={() => setChosen(weight)}>
                {isCheck ? <Check size={18} strokeWidth={3} /> : <Circle size={18} strokeWidth={2.6} />}
                {weight.name}
            </button>
        </li>
    );

    return (
        <div className="pn-trust">
            <div className="pn-scales">
                <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                    <path className="pn-cord" d="M25 13L5 68M25 13L45 68M75 21L55 76M75 21L95 76" />
                    <path className="pn-beam" d="M25 13L75 21" />
                </svg>
                <i className="pn-pole" aria-hidden="true" />
                <i className="pn-knob" aria-hidden="true" style={{ left: '25%', top: '13%' }} />
                <i className="pn-knob pn-knob--mid" aria-hidden="true" style={{ left: '50%', top: '17%' }} />
                <i className="pn-knob" aria-hidden="true" style={{ left: '75%', top: '21%' }} />
                <div className="pn-load pn-load--yes">
                    <ul>{CAN_CHECK.map((weight) => block(weight, true))}</ul>
                    <p>You can check</p>
                </div>
                <div className="pn-load">
                    <ul>{STILL_TRUST.map((weight) => block(weight, false))}</ul>
                    <p>You still trust</p>
                </div>
            </div>
            <div className="pn-told pn-told--light" aria-live="polite">
                <b>{chosen.name}</b>
                <p>{chosen.text}</p>
                <em className={`pn-state pn-state--${CAN_CHECK.includes(chosen) ? 'live' : 'designed'}`}>{CAN_CHECK.includes(chosen) ? 'You can check' : 'You trust'}</em>
            </div>
        </div>
    );
}
