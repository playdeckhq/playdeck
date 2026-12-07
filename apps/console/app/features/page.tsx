import { BODY_PARTS } from '@/lib/agent-body';
import { pageMetadata } from '@/lib/metadata';
import { APP_URL, FEATURE_GROUPS } from '@/lib/product';

import { Closing } from '../components/Closing';
import { FeatureRows } from '../components/Features';
import { PageShell } from '../components/PageShell';
import { StateLegend } from '../components/State';

export const metadata = pageMetadata({
    title: 'Every part of Playdeck, with its true state',
    description:
        'What a verified owner’s agent gets, the work it does, how it asks you first, how it proves who owns it, how it deals with other agents and how it keeps your keys. Each part is marked Live, In build or Designed, and an In build part names the one step left.',
    path: '/features',
});

export default function Features() {
    return (
        <PageShell
            current="features"
            title={['Every part of it,', 'with its true state.']}
            lede="What a verified owner’s agent gets, and everything the app does for you and for it. Each part is marked with how far along it is today."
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

            {FEATURE_GROUPS.map((group) => (
                <section key={group.id} className="container split" id={group.id}>
                    <div className="split-head">
                        <h2>{group.title}</h2>
                        <p>{group.intro}</p>
                    </div>
                    <div>
                        <FeatureRows items={group.items} />
                    </div>
                </section>
            ))}

            <Closing title={['The quickest way to see it', 'is to use it.']} href={APP_URL} label="Open the app" />
        </PageShell>
    );
}
