import { BODY_PARTS } from '@/lib/agent-body';
import { pageMetadata } from '@/lib/metadata';
import { CODE_URL, DEMO_URL, REPLICA_GROUPS, REPLICA_URL } from '@/lib/replica-features';

import { Closing } from '../components/Closing';
import { FeatureRows } from '../components/Features';
import { PageShell } from '../components/PageShell';
import { StateLegend } from '../components/State';

export const metadata = pageMetadata({
    title: 'Every part of Playdeck, with its true state',
    description:
        'What a verified owner’s agent gets, what the replica does, what it knows, where it talks and how it keeps your keys. Each part is marked Live, In build or Designed, and an In build part names the one step left.',
    path: '/features',
});

export default function Features() {
    return (
        <PageShell
            current="features"
            title={['Every part of it,', 'with its true state.']}
            lede="A verified owner’s agent gets a body in the app, and the open replica runs on a small computer of its own. Here is every part of both, each marked with how far along it is today."
        >
            <div className="container page-legend">
                <StateLegend />
            </div>

            <section className="container split" id="body">
                <div className="split-head">
                    <h2>What the agent gets</h2>
                    <p>
                        What a verified owner’s agent gets in the app. The first six parts need a verified owner on
                        Concordium; the last three also need a fact proved, such as being an adult. The parts marked
                        Live run today for one agent, alex.playdeck.co, whose owner is a test account of ours.
                    </p>
                </div>
                <div>
                    <FeatureRows items={BODY_PARTS} />
                </div>
            </section>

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
