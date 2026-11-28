'use client';

import { Clock, FolderLock, KeyRound, Layers, LockKeyhole, RefreshCw, type LucideIcon } from 'lucide-react';
import { useState, type KeyboardEvent } from 'react';

import { VERIFY_URL } from '../../../lib/product';

type PartId = 'host' | 'us' | 'anyone' | 'memory' | 'account' | 'code' | 'tokens' | 'rules' | 'notice';
type State = 'Live' | 'In build' | 'Designed';

const PARTS: Record<PartId, { name: string; text: string; state: State }> = {
    host: { name: 'Cloud host', text: 'The machine runs on Phala Cloud in Intel TDX. The hardware keeps its memory closed to the host it runs on.', state: 'Live' },
    us: { name: 'Us', text: 'Closed to us too. What our server can do is ask the vault to open your memory when the replica needs it.', state: 'Live' },
    anyone: { name: 'Anyone', text: 'The hardware signs a statement of which code is inside. The verify page shows it with the evidence, so anyone can repeat the check.', state: 'Live' },
    memory: { name: 'The key to your memory', text: 'Made on our server, then locked with a key derived inside the machine, so only the vault can open it.', state: 'Live' },
    account: { name: 'The replica’s own account key', text: 'It never leaves the vault, and signs a payment only after you approve it.', state: 'Live' },
    code: { name: 'What runs inside', text: 'Our published code on dstack, over a base image pinned by its digest. The packages it installs at start are not pinned by hash yet.', state: 'Live' },
    tokens: { name: 'App tokens', text: 'Encrypted on our server, with a key the server holds. The vault side of moving them in is written; the server asking it for each call is left.', state: 'In build' },
    rules: { name: 'Rules', text: 'Your rules and the replica’s signing key are on our server today. Sealed from us is the goal once they move in.', state: 'In build' },
    notice: { name: 'Notice before new code', text: 'A contract that decides which code may receive the keys, behind a timelock, so the code cannot be swapped without days of public notice.', state: 'Designed' },
};

const RIM: { id: PartId; text: string; path: string; offset: string }[] = [
    { id: 'host', text: 'Cloud host: closed', path: 'pn-rim-top', offset: '25%' },
    { id: 'us', text: 'Us: closed', path: 'pn-rim-left', offset: '50%' },
    { id: 'anyone', text: 'Anyone: can check the code', path: 'pn-rim-low', offset: '66%' },
];

// How the replica on its own Sprite keeps its memory, live today (services/sprite/src/sealed.js and the Memory page).
const ON_SPRITE: { icon: LucideIcon; text: string }[] = [
    { icon: LockKeyhole, text: 'Encrypted on its own disk with a key made in your browser.' },
    { icon: KeyRound, text: 'Opens with your passkey or your recovery key.' },
    { icon: Clock, text: 'Locks itself after a day, or press Lock now.' },
    { icon: RefreshCw, text: 'Make a new key and the old one opens nothing.' },
    { icon: Layers, text: 'Save points keep it sealed inside.' },
];

const INSIDE: PartId[] = ['memory', 'account'];
const OUTSIDE: PartId[] = ['tokens', 'rules', 'notice'];
const DOTS = [20, 70, 110, 160, 200, 250, 290, 340];

/** Where the memory is locked: on the replica's own Sprite, and in the app's vault, drawn as a round door with who can see
 * in written on its rim and what it holds behind its window. */
export function Vault() {
    const [chosen, setChosen] = useState<PartId>('us');
    const part = PARTS[chosen];
    const press = (id: PartId) => ({ 'aria-pressed': id === chosen, onClick: () => setChosen(id) });
    const onKey = (id: PartId) => (event: KeyboardEvent) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        setChosen(id);
    };

    return (
        <div className="pn-vault">
            <div className="pn-vault-sprite">
                <h3 className="pn-vault-head">
                    On its Sprite <em className="pn-state pn-state--live">Live</em>
                </h3>
                <ul className="pn-sealed">
                    {ON_SPRITE.map(({ icon: Icon, text }) => (
                        <li key={text}>
                            <Icon size={19} strokeWidth={2.2} aria-hidden />
                            {text}
                        </li>
                    ))}
                </ul>
            </div>

            <div className="pn-vault-app">
            <h3 className="pn-vault-head">In the app</h3>
            <div className="pn-door">
                <svg viewBox="0 0 480 480">
                    <defs>
                        <path id="pn-rim-top" d="M64 240a176 176 0 1 1 352 0a176 176 0 1 1 -352 0" />
                        <path id="pn-rim-left" d="M240 416a176 176 0 0 1 0 -352" />
                        <path id="pn-rim-low" d="M46 240a194 194 0 0 0 388 0" />
                    </defs>
                    <rect className="pn-hinge" x="14" y="150" width="34" height="56" rx="10" />
                    <rect className="pn-hinge" x="14" y="274" width="34" height="56" rx="10" />
                    <circle className="pn-door-face" cx="240" cy="240" r="214" />
                    {DOTS.map((angle) => (
                        <circle key={angle} className="pn-bolt" cx={240 + 150 * Math.cos((angle * Math.PI) / 180)} cy={240 + 150 * Math.sin((angle * Math.PI) / 180)} r="5" />
                    ))}
                    <circle className="pn-door-ring" cx="240" cy="240" r="128" />
                    <circle className="pn-door-window" cx="240" cy="240" r="114" />
                    {RIM.map((rim) => (
                        <text key={rim.id} role="button" tabIndex={0} className="pn-rim" {...press(rim.id)} onKeyDown={onKey(rim.id)}>
                            <textPath href={`#${rim.path}`} startOffset={rim.offset} textAnchor="middle">
                                {rim.text}
                            </textPath>
                        </text>
                    ))}
                </svg>
                <div className="pn-window">
                    {INSIDE.map((id) => (
                        <button key={id} type="button" {...press(id)}>
                            <span>
                                <KeyRound size={22} strokeWidth={2.4} />
                            </span>
                            {id === 'memory' ? 'Your memory key' : 'Its own account key'}
                        </button>
                    ))}
                    <button type="button" className="pn-window-code" {...press('code')}>
                        <LockKeyhole size={14} /> What runs inside
                    </button>
                </div>
            </div>

            <div className="pn-outside-wrap">
                <p id="pn-outside-label">Not inside yet</p>
                <ul className="pn-outside" aria-labelledby="pn-outside-label">
                {OUTSIDE.map((id) => (
                    <li key={id}>
                        <button type="button" {...press(id)}>
                            <FolderLock size={17} />
                            {PARTS[id].name}
                            <em className={PARTS[id].state === 'Designed' ? 'is-designed' : undefined}>{PARTS[id].state}</em>
                        </button>
                    </li>
                ))}
                </ul>
            </div>

            <div className="pn-told" aria-live="polite">
                <b>{part.name}</b>
                <p>
                    {part.text} {chosen === 'anyone' ? <a href={VERIFY_URL}>Open the verify page</a> : null}
                </p>
                <em className={`pn-state pn-state--${part.state === 'Live' ? 'live' : part.state === 'In build' ? 'build' : 'designed'}`}>{part.state}</em>
            </div>
            </div>
        </div>
    );
}
