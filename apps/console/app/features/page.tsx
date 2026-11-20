import { pageMetadata } from '@/lib/metadata';
import { APP_URL } from '../../lib/product';
import { FEATURE_GROUPS } from '@/lib/product';

import { Closing } from '../components/Closing';
import { FeatureRows } from '../components/Features';
import { PageShell } from '../components/PageShell';
import { StateLegend } from '../components/State';

export const metadata = pageMetadata({
    title: 'Playdeck features, each with its true state',
    description:
        'What a Playdeck persona does and what protects it: the work, the verified owner, the sealed vault and the record. Every part is marked Live, Built, In build or Designed.',
    path: '/features',
});

export default function Features() {
    return (
        <PageShell
            current="features"
            title={['Every part of Playdeck,', 'with its true state.']}
            lede="What the persona does, and what protects it. About half of it runs today, on Concordium testnet or at the app’s public address, and the persona is moving onto open parts: Pydantic AI for its engine, Mem0 under its sealed memory, A2A and ERC-8004 for other agents. The sealed vault is built and has run on Phala Cloud, your app keys are not in it yet, and every line says how far along it is."
        >
            <div className="container page-legend">
                <StateLegend />
            </div>

            {FEATURE_GROUPS.map((group) => (
                <section key={group.id} className="container split" id={group.id}>
                    <div className="split-head">
                        <h2>{group.title}</h2>
                        <p>{group.intro}</p>
                    </div>
                    <FeatureRows items={group.items} />
                </section>
            ))}

            <Closing title={['The fastest way to see it', 'is to use it.']} href={APP_URL} label="Open the app" />
        </PageShell>
    );
}
