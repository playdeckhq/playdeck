import { pageMetadata } from '@/lib/metadata';
import { APP_URL } from '@/lib/product';

import { Closing } from '../components/Closing';
import { Architecture } from '../components/diagrams/Architecture';
import { ConnectApp } from '../components/diagrams/ConnectApp';
import { Gate } from '../components/diagrams/Gate';
import { OffSwitch } from '../components/diagrams/OffSwitch';
import { PersonaActs } from '../components/diagrams/PersonaActs';
import { SevenSteps } from '../components/diagrams/SevenSteps';
import { WhoHoldsWhat } from '../components/diagrams/WhoHoldsWhat';
import { PageShell } from '../components/PageShell';
import { StateLegend } from '../components/State';

export const metadata = pageMetadata({
    title: 'How Playdeck works, in seven diagrams',
    description:
        'The whole stack, who holds what, how you get started, how an app is connected, how the agent decides, how a caller is checked and how you switch it off. Each diagram says how much of it runs today.',
    path: '/how-it-works',
});

const DIAGRAMS = [
    { href: '#the-whole-stack', label: 'The whole stack' },
    { href: '#who-holds-what', label: 'Who holds what' },
    { href: '#getting-started', label: 'Getting started' },
    { href: '#connecting-an-app', label: 'Connecting an app' },
    { href: '#when-the-agent-acts', label: 'When the agent acts' },
    { href: '#the-gate', label: 'The gate' },
    { href: '#the-off-switch', label: 'The off switch' },
];

export default function HowItWorks() {
    return (
        <PageShell
            current="how-it-works"
            title={['How it works,', 'drawn out.']}
            lede="Seven diagrams, from the whole stack to how you switch it off. Some of what they show is still a design, so each one ends with a line that says how much of it runs today."
        >
            <nav className="jump" aria-label="Diagrams on this page">
                <ul>
                    {DIAGRAMS.map((diagram) => (
                        <li key={diagram.href}>
                            <a href={diagram.href}>{diagram.label}</a>
                        </li>
                    ))}
                </ul>
            </nav>

            <div className="container page-legend">
                <StateLegend />
            </div>

            <Architecture />
            <WhoHoldsWhat />
            <SevenSteps />
            <ConnectApp />
            <PersonaActs />
            <Gate />
            <OffSwitch />

            <Closing title={['See it for yourself,', 'in the app.']} href={APP_URL} label="Open the app" />
        </PageShell>
    );
}
