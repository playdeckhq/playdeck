'use client';

import { Link2, Link2Off } from '@/app/components/icons';
import { useEffect, useState } from 'react';

const LINES = [
    { who: 'Your rule', at: '22:14', what: 'Answered on GitHub #38' },
    { who: 'Your rule', at: '01:05', what: 'Turned away a post on Slack' },
    { who: 'It asked', at: '04:20', what: 'Drafted a reply on GitHub #43' },
    { who: 'You', at: '09:41', what: 'Changed the reply and approved it' },
];
const CHANGED = 'Posted on Slack';
const FIRST = '0'.repeat(64);

// The same way the agent does it: each receipt is hashed together with the hash of the one before.
async function chain(lines: string[]): Promise<string[]> {
    const hashes: string[] = [];
    for (const [index, line] of lines.entries()) {
        const bytes = new TextEncoder().encode(JSON.stringify([index + 1, line, hashes[index - 1] ?? FIRST]));
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        hashes.push(Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(''));
    }
    return hashes;
}

const brief = (hash: string | undefined) => (hash === undefined ? '' : `${hash.slice(0, 4)}…${hash.slice(-4)}`);

/** A chain of receipts the reader can tamper with. The hashes are worked out in this browser. */
export function Receipts() {
    const [isTampered, setTampered] = useState(false);
    const [kept, setKept] = useState<string[]>([]);
    const [real, setReal] = useState<string[]>([]);

    useEffect(() => {
        let isOpen = true;
        const words = LINES.map((line) => line.what);
        Promise.all([chain(words), chain(words.map((word, index) => (index === 1 ? CHANGED : word)))]).then(
            ([before, after]) => {
                if (!isOpen) return;
                setKept(before);
                setReal(after);
            },
            (error: unknown) => console.error('the receipts could not be hashed', error),
        );
        return () => {
            isOpen = false;
        };
    }, []);

    return (
        <div className="pn-chain">
            <ol>
                {LINES.map((line, index) => {
                    const isBroken = isTampered && kept[index] !== real[index];
                    return (
                        <li key={line.what} className={isBroken ? 'is-broken' : undefined}>
                            <span className="pn-paper">
                                <small>
                                    #{index + 412} <time>{line.at}</time>
                                </small>
                                <b>{isTampered && index === 1 ? CHANGED : line.what}</b>
                                <small>{line.who}</small>
                                <code>{isBroken ? 'does not fit' : brief(kept[index])}</code>
                            </span>
                            <span className="pn-ring">{isBroken ? <Link2Off size={17} /> : <Link2 size={17} />}</span>
                        </li>
                    );
                })}
            </ol>
            <p aria-live="polite">
                <button type="button" onClick={() => setTampered(!isTampered)}>
                    {isTampered ? 'Put it back' : 'Rewrite the second one'}
                </button>
                {isTampered ? 'One receipt rewritten, and everything from it on stops fitting.' : 'Each one carries the hash of the one before, worked out here in your browser.'}
            </p>
        </div>
    );
}
