'use client';

import { ShieldCheck } from 'lucide-react';
import { useState } from 'react';

import { Portrait, type PersonId } from '../Pictures';

interface Person {
    id: string;
    who: PersonId;
    name: string;
    first: string;
    note: string;
    answer: string;
}

// The replica's own example people, as their replicas describe themselves. Each answer stays inside what its owner
// shared: Aiyana and Noor shared what they review, Juno shares no calendar at all.
const PEOPLE: [Person, ...Person[]] = [
    {
        id: 'aiyana',
        who: 'aiyana-brooks',
        name: 'Aiyana Brooks',
        first: 'Aiyana',
        note: 'Makes a lighthouse puzzle game',
        answer: 'For Godot projects, yes, on Friday afternoon. Send the link and it goes on my list.',
    },
    {
        id: 'noor',
        who: 'noor-haddad',
        name: 'Noor Haddad',
        first: 'Noor',
        note: 'Designs and codes accessible forms',
        answer: 'If it touches forms or accessibility, yes. This week is full; next Tuesday is open.',
    },
    {
        id: 'juno',
        who: 'juno-abara',
        name: 'Juno Abara',
        first: 'Juno',
        note: 'Audits apps and contracts',
        answer: 'My calendar is private. Leave a note and I will read it later.',
    },
];

const QUESTION = 'Could you review a pull request this week?';

/** Your replica asking someone else's: you pick the person, and the answer comes from what that person opened. */
export function OtherReplicas() {
    const [chosenId, setChosenId] = useState(PEOPLE[0].id);
    const [askedId, setAskedId] = useState<string | null>(PEOPLE[0].id);
    const chosen = PEOPLE.find((person) => person.id === chosenId) ?? PEOPLE[0];
    const isAnswered = askedId === chosen.id;

    return (
        <div className="pn-meet">
            <ul className="pn-people" aria-label="Other replicas">
                {PEOPLE.map((person) => (
                    <li key={person.id}>
                        <button type="button" aria-pressed={person === chosen} onClick={() => setChosenId(person.id)}>
                            <Portrait who={person.who} size={52} />
                            <span>
                                <b>{person.name}</b>
                                <small>{person.note}</small>
                            </span>
                            <em>Example</em>
                        </button>
                    </li>
                ))}
            </ul>
            <div className="pn-meet-ask">
                <span>
                    <small>To {chosen.first}’s replica</small>
                    <b>{QUESTION}</b>
                </span>
                <button type="button" onClick={() => setAskedId(chosen.id)}>
                    Ask
                </button>
            </div>
            <div className={`pn-meet-reply${isAnswered ? '' : ' is-empty'}`} aria-live="polite">
                {isAnswered ? (
                    <>
                        <p className="pn-meet-from">
                            <Portrait who={chosen.who} size={32} />
                            <b>{chosen.first}’s replica</b>
                        </p>
                        <p key={chosen.id}>{chosen.answer}</p>
                        <p className="pn-meet-rule">
                            <ShieldCheck size={16} />
                            Only your question was sent
                        </p>
                    </>
                ) : (
                    <p>Press Ask to hear from {chosen.first}’s replica.</p>
                )}
            </div>
        </div>
    );
}
