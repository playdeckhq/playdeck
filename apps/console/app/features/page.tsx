import { pageMetadata } from '@/lib/metadata';
import { CODE_URL, DEMO_URL, REPLICA_GROUPS, REPLICA_URL } from '@/lib/replica-features';

import { Closing } from '../components/Closing';
import { FeatureRows } from '../components/Features';
import { PageShell } from '../components/PageShell';
import { StateLegend } from '../components/State';

export const metadata = pageMetadata({
    title: 'Every part of the Playdeck replica, with its true state',
    description:
        'What the Playdeck replica does, what it knows, where it talks and how it keeps your keys. Each part is marked Live, In build or Designed, and an In build part names the one step left.',
    path: '/features',
});

export default function Features() {
    return (
        <PageShell
            current="features"
            title={['Every part of the replica,', 'with its true state.']}
            lede="The replica runs on a small computer of its own and works while you are away. Here is every part of it, each marked with how far along it is today."
        >
            <div className="container page-legend">
                <StateLegend />
            </div>

            {REPLICA_GROUPS.map((group) => (
                <section key={group.id} className="container split" id={group.id}>
                    <div className="split-head">
                        <h2>{group.title}</h2>
                        <p>{group.intro}</p>
                    </div>
                    <div>
                        <FeatureRows items={group.items} />
                        {group.note && <p className="split-note">{group.note}</p>}
                    </div>
                </section>
            ))}

            <div className="container">
                <p className="fineprint">
                    The replica’s code started on 25 November 2026 and is public, with 104 tests and no packages to install.{' '}
                    <a href={CODE_URL}>Read the code</a>, or visit <a href={REPLICA_URL}>the first replica’s public page</a>,
                    which takes messages only while its owner has opened it.
                </p>
            </div>

            <Closing title={['The quickest way to see it', 'is the demo.']} href={DEMO_URL} label="Try the demo" />
        </PageShell>
    );
}
