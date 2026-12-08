'use client';

import { Fingerprint, LockKeyhole, LockKeyholeOpen, ReceiptText, ShieldCheck } from '@/app/components/icons';
import { useState } from 'react';

import { AppMark, Portrait, type AppId } from '../Pictures';

const KEYS: AppId[] = ['github', 'gmail', 'slack', 'telegram'];

/** The agent's own computer as a device with a status screen, and the gateway as a key tag that stays outside it. */
export function Runs() {
    const [isOpen, setOpen] = useState(false);

    return (
        <div className="pn-runs">
            <div className="pn-callers">
                <p className="pn-owner">
                    <Portrait who="ava" size={52} />
                    <span>
                        <b>You,</b> by passkey
                    </span>
                </p>
                <p className="pn-visitor">
                    <Portrait who="lucas" size={46} />
                    <span>Hears only what you opened</span>
                </p>
            </div>

            <div className="pn-device">
                <i className="pn-vents" aria-hidden="true" />
                <div className="pn-screen" aria-live="polite">
                    <p className="pn-awake-line">
                        <i aria-hidden="true" />
                        Awake, 14 h
                    </p>
                    <p>
                        <Fingerprint size={18} />
                        {isOpen ? 'Memory open, locks in 23 h' : 'Memory locked'}
                    </p>
                    <p>
                        <ShieldCheck size={18} />
                        Rules: 6
                    </p>
                    <p>
                        <ReceiptText size={18} />
                        Last receipt 2 min ago
                    </p>
                    <div className="pn-waiting">
                        <AppMark app="github" size={30} />
                        <span>
                            <b>Reply to Emma on GitHub</b>
                            <em>Checked by your rules</em>
                        </span>
                    </div>
                </div>
                <button type="button" className="pn-unlock" aria-pressed={isOpen} onClick={() => setOpen(!isOpen)} aria-label={isOpen ? 'Lock the memory' : 'Open the memory'}>
                    {isOpen ? <LockKeyholeOpen size={20} /> : <LockKeyhole size={20} />}
                </button>
            </div>

            <div className="pn-tag-wrap">
                <div className="pn-tag">
                    <i className="pn-tag-ring" aria-hidden="true" />
                    <b>Gateway</b>
                    <ul aria-label="App keys it holds">
                        {KEYS.map((app) => (
                            <li key={app}>
                                <AppMark app={app} size={38} />
                            </li>
                        ))}
                    </ul>
                </div>
                <p>Keys stay out here</p>
            </div>
        </div>
    );
}
