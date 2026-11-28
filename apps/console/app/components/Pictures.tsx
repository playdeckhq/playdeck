// The pictures come from `scripts/build-assets.mjs`, which also records where they are from and their licences.

// The last three are the replica's own example people, with the same faces as on their replica pages.
export type PersonId = 'ava' | 'emma' | 'clara' | 'noah' | 'tomas' | 'lena' | 'sofia' | 'oliver' | 'mia' | 'lucas' | 'jonas' | 'aiyana-brooks' | 'noor-haddad' | 'juno-abara';
export type AppId = 'gmail' | 'calendar' | 'drive' | 'linkedin' | 'telegram' | 'github' | 'notion' | 'slack' | 'x';

/** A drawn portrait of one of the example people. Decorative: wherever it matters, the name stands next to it. */
export function Portrait({ who, size }: { who: PersonId; size: number }) {
    return <img className="portrait" src={`/people/${who}.svg`} alt="" width={size} height={size} decoding="async" />;
}

/** The logo of an app a persona connects to, on a white tile. */
export function AppMark({ app, size }: { app: AppId; size: number }) {
    return (
        <span className="app-mark" style={{ width: size, height: size }}>
            <img src={`/apps/${app}.svg`} alt="" width={size} height={size} decoding="async" />
        </span>
    );
}
