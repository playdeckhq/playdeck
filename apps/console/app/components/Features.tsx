import { FEATURE_GROUPS, STATE_MEANING, STATES, type Feature, type GroupId } from '@/lib/product';

import { State } from './State';

/** One part per row: its name, what it does, and how far along it is. */
export function FeatureRows({ items }: { items: Feature[] }) {
    return (
        <ul className="rows">
            {items.map((item) => (
                <li key={item.name}>
                    <h3>{item.name}</h3>
                    <p>{item.does}</p>
                    <State value={item.state} />
                </li>
            ))}
        </ul>
    );
}

/** The parts sorted by how far along they are. `groups` narrows it to the parts a page is about. */
export function Standing({ groups }: { groups?: GroupId[] }) {
    const items = FEATURE_GROUPS.filter((group) => groups === undefined || groups.includes(group.id)).flatMap((group) => group.items);
    return (
        <dl className="standing">
            {STATES.map((state) => {
                const names = items.filter((item) => item.state === state).map((item) => item.name);
                if (names.length === 0) return null;
                return (
                    <div key={state}>
                        <dt>
                            <State value={state} />
                            <span>{STATE_MEANING[state]}</span>
                        </dt>
                        <dd>
                            <ul>
                                {names.map((name) => (
                                    <li key={name}>{name}</li>
                                ))}
                            </ul>
                        </dd>
                    </div>
                );
            })}
        </dl>
    );
}
