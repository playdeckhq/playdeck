import type { BuildState } from '../../lib/product';

export interface Part {
    part: string;
    code: string;
    does: string;
    state: BuildState;
    href?: string;
}

const STATE_CLASS: Record<BuildState, string> = {
    Live: 'part-state part-state--live',
    'In build': 'part-state part-state--build',
    Designed: 'part-state',
};

export function Parts({ items }: { items: Part[] }) {
    return (
        <dl className="parts">
            {items.map((item) => (
                <div key={item.part}>
                    <dt>
                        {item.part}
                        <code>{item.code}</code>
                    </dt>
                    <dd>
                        {item.does}
                        {item.href === undefined ? null : (
                            <>
                                {' '}
                                <a href={item.href}>See it</a>
                            </>
                        )}
                    </dd>
                    <dd className={STATE_CLASS[item.state]}>{item.state}</dd>
                </div>
            ))}
        </dl>
    );
}

/** A section heading in the site's two-line style. A headline about a part that is not live carries its label. */
export function Title({ lines, state }: { lines: [string, string]; state?: BuildState }) {
    return (
        <h2>
            <span>{lines[0]}</span>
            <span className="serif">{lines[1]}</span>
            {state === undefined ? null : <span className={`tag ${state === 'In build' ? 'tag--sun' : 'tag--mint'} h2-state`}>{state}</span>}
        </h2>
    );
}
