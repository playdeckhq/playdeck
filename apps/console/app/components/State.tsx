import { STATE_MEANING, STATES, type BuildState } from '@/lib/product';

const CLASS: Record<BuildState, string> = {
    Live: 'tag tag--mint',
    Built: 'tag tag--sky',
    'In build': 'tag tag--sun',
    Designed: 'tag',
};

export function State({ value }: { value: BuildState }) {
    return <span className={CLASS[value]}>{value}</span>;
}

/** What the four words mean, shown once near the top of a page that uses them. */
export function StateLegend() {
    return (
        <ul className="legend">
            {STATES.map((state) => (
                <li key={state}>
                    <State value={state} />
                    {STATE_MEANING[state]}
                </li>
            ))}
        </ul>
    );
}
