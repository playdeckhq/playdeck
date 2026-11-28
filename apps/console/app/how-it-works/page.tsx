import { pageMetadata } from '@/lib/metadata';
import { CODE_URL, DEMO_URL, REPLICA_URL } from '@/lib/replica-features';

import { Closing } from '../components/Closing';
import { PageShell } from '../components/PageShell';
import { GettingStarted } from '../components/replica-diagrams/GettingStarted';
import { TakingItBack } from '../components/replica-diagrams/TakingItBack';
import { VisitorGets } from '../components/replica-diagrams/VisitorGets';
import { WhenItActs } from '../components/replica-diagrams/WhenItActs';
import { WholeReplica } from '../components/replica-diagrams/WholeReplica';
import { WhoHolds } from '../components/replica-diagrams/WhoHolds';
import { StateLegend } from '../components/State';

export const metadata = pageMetadata({
    title: 'How the Playdeck replica works, in six diagrams',
    description:
        'What the replica is made of, who holds what, how you set it up, when it acts, what a visitor gets and how you take it back. Each diagram says how much of it runs today.',
    path: '/how-it-works',
});

// The three flows, in the order an owner meets them. Each says only what runs today; the diagrams below go deeper.
const FLOWS = [
    {
        title: 'You set it up',
        body: 'One command makes its computer and opens the setup page. Give it a name and make a passkey: there is no account and no password. Your browser makes the key to its memory, and you write it down as your recovery key.',
    },
    {
        title: 'It works',
        body: 'It does what your rules allow and asks you for the rest: what it may do alone, what it asks you first, what it never does, and how often a day. What a rule holds waits for you in Needs you, and every decision and act leaves a receipt.',
    },
    {
        title: 'Someone asks',
        body: 'A visitor writes on its public page and hears only the facts you opened. Nothing else is in their reach but leaving you a note. The page stays closed until you open it.',
    },
];

const DIAGRAMS = [
    { href: '#the-whole-replica', label: 'The whole replica' },
    { href: '#who-holds-what', label: 'Who holds what' },
    { href: '#getting-started', label: 'Getting started' },
    { href: '#when-it-acts', label: 'When it acts' },
    { href: '#what-a-visitor-gets', label: 'What a visitor gets' },
    { href: '#taking-it-back', label: 'Taking it back' },
];

export default function HowItWorks() {
    return (
        <PageShell
            current="how-it-works"
            title={['How it works,', 'drawn out.']}
            lede="Three flows in short, then six diagrams of the replica, from what it is made of to how you take it back. Each one ends with a line that says how much of it runs today."
        >
            <section className="container">
                <ol className="lanes">
                    {FLOWS.map((flow) => (
                        <li key={flow.title}>
                            <h2 className="flow-title">{flow.title}</h2>
                            <p>{flow.body}</p>
                        </li>
                    ))}
                </ol>
                <p className="fineprint">
                    The first replica’s <a href={REPLICA_URL}>public page</a> is live and takes messages only while its
                    owner has opened it. Its <a href={CODE_URL}>code</a> is public.
                </p>
            </section>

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

            <WholeReplica />
            <WhoHolds />
            <GettingStarted />
            <WhenItActs />
            <VisitorGets />
            <TakingItBack />

            <Closing title={['See the owner’s side,', 'with a made-up person.']} href={DEMO_URL} label="Open the demo" />
        </PageShell>
    );
}
