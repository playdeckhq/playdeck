'use client';

import { RotateCcw, Trash2 } from '@/app/components/icons';
import { useState, type CSSProperties } from 'react';

import { AppMark, Portrait, type AppId, type PersonId } from '../Pictures';

interface Fact {
    id: string;
    face: { person: PersonId } | { app: AppId };
    text: string;
    from: string;
    isOpen: boolean;
}

const FACTS: Fact[] = [
    { id: 'emma', face: { person: 'emma' }, text: 'Emma Clarke prefers email', from: 'You told it', isOpen: false },
    { id: 'noah', face: { person: 'noah' }, text: 'Noah Reed works at Northwind', from: 'linkedin.com', isOpen: false },
    { id: 'style', face: { person: 'ava' }, text: 'Skip the thanks when writing', from: 'A draft you changed', isOpen: false },
    { id: 'tide', face: { app: 'github' }, text: 'You built Tide in the open', from: 'github.com', isOpen: true },
    { id: 'conf', face: { app: 'x' }, text: 'Going to a conference in Berlin', from: 'x.com', isOpen: false },
];

function Face({ fact, size }: { fact: Fact; size: number }) {
    return 'person' in fact.face ? <Portrait who={fact.face.person} size={size} /> : <AppMark app={fact.face.app} size={size - 6} />;
}

/** What the agent knows, as a stack of facts. The front one says where it came from and who may hear it. */
export function Knows() {
    const [facts, setFacts] = useState(FACTS);
    const [front, ...behind] = facts;

    const toFront = (id: string) => setFacts([...facts.filter((fact) => fact.id === id), ...facts.filter((fact) => fact.id !== id)]);
    const toggle = () => setFacts(facts.map((fact) => (fact === front ? { ...fact, isOpen: !fact.isOpen } : fact)));

    return (
        <div className="pn-knows">
            <div className="pn-orbit" aria-hidden="true">
                <span style={{ left: '9%', top: '14%' }}>
                    <Portrait who="noah" size={62} />
                </span>
                <span style={{ left: '5%', top: '48%' }}>
                    <AppMark app="github" size={46} />
                </span>
                <span style={{ left: '11%', top: '78%' }}>
                    <Portrait who="clara" size={56} />
                </span>
                <span style={{ left: '89%', top: '10%' }}>
                    <AppMark app="x" size={44} />
                </span>
                <span className="pn-you-pill" style={{ left: '90%', top: '40%' }}>
                    You
                </span>
                <span style={{ left: '94%', top: '62%' }}>
                    <AppMark app="linkedin" size={44} />
                </span>
                <span style={{ left: '88%', top: '84%' }}>
                    <Portrait who="lucas" size={58} />
                </span>
            </div>

            <div className="pn-stack">
                {behind
                    .slice(0, 3)
                    .reverse()
                    .map((fact, index, shown) => (
                        <button key={fact.id} type="button" className="pn-fact pn-fact--back" style={{ '--depth': shown.length - index } as CSSProperties} onClick={() => toFront(fact.id)}>
                            <Face fact={fact} size={34} />
                            <span>{fact.text}</span>
                        </button>
                    ))}
                {front === undefined ? (
                    <div className="pn-fact pn-fact--front pn-fact--empty">
                        <p>All forgotten. The words are gone from the disk; the receipts stay.</p>
                        <button type="button" onClick={() => setFacts(FACTS)}>
                            <RotateCcw size={15} /> Start over
                        </button>
                    </div>
                ) : (
                    <div className="pn-fact pn-fact--front" aria-live="polite">
                        <div className="pn-fact-head">
                            <Face fact={front} size={56} />
                            <b>{front.text}</b>
                        </div>
                        <span className="pn-from-chip">{front.from}</span>
                        <div className="pn-fact-foot">
                            <button type="button" role="switch" aria-checked={!front.isOpen} className="pn-switch" onClick={toggle}>
                                <i aria-hidden="true" />
                                {front.isOpen ? 'Anyone who asks may hear it' : 'Only you may hear it'}
                            </button>
                            <button type="button" onClick={() => setFacts(behind)}>
                                <Trash2 size={15} /> Forget
                            </button>
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}
