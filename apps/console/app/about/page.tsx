import Link from 'next/link';

import { pageMetadata } from '@/lib/metadata';
import { STATE_MEANING, type Feature } from '@/lib/product';
import { CODE_URL, DEMO_URL, REPLICA_URL } from '@/lib/replica-features';

import { Closing } from '../components/Closing';
import { FeatureRows } from '../components/Features';
import { PageShell } from '../components/PageShell';
import { State } from '../components/State';

export const metadata = pageMetadata({
    title: 'About Playdeck',
    description:
        'Playdeck is a replica of you that works while you are away, by your rules. What it is, why it is built this way, what it runs on, where it honestly stands, who is behind it and what comes next.',
    path: '/about',
});

const ORDINARY = [
    'Your app token sits in the company’s database, where the company can read it and use it',
    'Its code can change at any time, and you would not know',
    'Logs and backups hold more copies',
    'All you get in return is a promise in a privacy policy',
];

const BY_DESIGN = [
    'Its rules sit outside the model, in plain code, so nothing the model reads can widen them',
    'Your app keys are never on its machine. Each outside call goes through a gateway that adds the key on the way out',
    'What it knows of you is locked with a key made in your browser. Locked, the disk alone gives nothing away',
    'Every decision and every act leaves a receipt that carries the hash of the one before it',
    'Its code is open, and one command makes a machine of your own to run it on',
];

const LIVE = [
    'Setup with a name and a passkey, and a recovery key',
    'Rules: alone, ask first or never, with daily limits',
    'Needs you: held drafts wait for your yes',
    'Suggested rules after the same choice three times',
    'Memory with sources, private until you open it, and forget',
    'Head start from your own GitHub, LinkedIn or X',
    'Memory locked with your key',
    'Receipts, each carrying the hash of the one before',
    'Public page, closed until its owner opens it',
    'A heartbeat that keeps it awake day and night',
    'Demo with a made-up person',
    'A meeting time settled between two replicas, set on your yes',
    'The model through the gateway, and GitHub connected through it',
];

// Written and tested, not yet run live. A part moves up to LIVE only once it runs on the replica's own computer, so
// each one names the single step still left.
const NEXT_STEPS: Feature[] = [
    {
        name: 'Looking after your issues',
        does: 'It reads new issues in the repositories you list and drafts the reply you would send, which meets your rules like any other act. Step left: listing the first repository.',
        state: 'In build',
    },
    {
        name: 'Gmail',
        does: 'It drafts a reply to mail from people, only while your memory is open, and every reply waits for your yes. Step left: connecting the mailbox. The code is written and has not run live.',
        state: 'In build',
    },
    {
        name: 'Google Calendar',
        does: 'Your busy times count when it offers times to another replica, and a meeting you approve is added to your calendar. Step left: connecting the calendar.',
        state: 'In build',
    },
    {
        name: 'Approvals on Telegram',
        does: 'Approve, decline, or answer in your own words, from the one chat you paired. Step left: connecting the bot.',
        state: 'In build',
    },
    {
        name: 'Slack',
        does: 'It asks you on Slack, and posts there when a rule allows it. Step left: connecting the workspace.',
        state: 'In build',
    },
    {
        name: 'Notion and Google Drive',
        does: 'It looks things up there when you ask, and only reads. Step left: connecting the two.',
        state: 'In build',
    },
    {
        name: 'A new recovery key',
        does: 'If you think someone saw your recovery key, you make a new one. Everything is encrypted again and the old key opens nothing. Step left: it is tested on a laptop, not run live yet.',
        state: 'In build',
    },
];

export default function About() {
    return (
        <PageShell
            current="about"
            title={['About Playdeck,', 'and where it honestly stands.']}
            lede="Playdeck is a replica of you that works while you are away, by your rules. It learns from what you say and from every draft you change, and it asks before it does what you have not allowed."
        >
            <section className="container split">
                <div className="split-head">
                    <h2>What it is</h2>
                </div>
                <div>
                    <div className="prose">
                        <p>
                            Your replica runs on a small cloud computer of its own and works while you are away. It answers
                            the people who write to it, and what a rule holds back waits for you. It learns from what you
                            tell it and from every draft you change before it goes.
                        </p>
                        <p>
                            You set the rules. For each kind of act it does it alone, asks you first or never does it, with
                            a limit per day. What a rule holds waits for you to approve it, change it or decline it. Make the
                            same choice three times and it suggests a rule, which counts only once you accept it.
                        </p>
                        <p>
                            It remembers in a graph of facts, each with its source. A fact stays private until you open it,
                            and you can forget any of them. For a head start, give it your own GitHub, LinkedIn, X or web
                            page: it reads the page once, a fact taken from running text must quote words that are on the
                            page, and nothing is kept until you tick it.
                        </p>
                        <p>Setting one up takes one command, a name and a passkey. There is no account and no password.</p>
                    </div>
                    <p className="split-note">
                        Try the <a href={DEMO_URL}>demo</a> with a made-up person: it runs in your browser and sends
                        nothing. The <a href={REPLICA_URL}>first replica’s public page</a> takes messages only while its
                        owner has opened it.
                    </p>
                </div>
            </section>

            <section className="container split">
                <div className="split-head">
                    <h2>Why it is built this way</h2>
                    <p>It acts in your name, so the model is never the last word.</p>
                </div>
                <div>
                    <div className="two">
                        <div className="list list--no">
                            <h3>With an ordinary AI assistant</h3>
                            <ul>
                                {ORDINARY.map((item) => (
                                    <li key={item}>{item}</li>
                                ))}
                            </ul>
                        </div>
                        <div className="list list--yes">
                            <h3>With your replica</h3>
                            <ul>
                                {BY_DESIGN.map((item) => (
                                    <li key={item}>{item}</li>
                                ))}
                            </ul>
                        </div>
                    </div>
                    <p className="split-note">
                        All five run today on the first replica. The <Link href="/security">security page</Link> says who
                        holds which key and what you still have to trust.
                    </p>
                </div>
            </section>

            <section className="container split" id="stack">
                <div className="split-head">
                    <h2>What it runs on</h2>
                    <p>Open code on a computer of its own. The earlier app keeps its key in a vault on Phala.</p>
                </div>
                <div>
                    <div className="stand">
                        <article>
                            <h3>A small cloud computer of its own</h3>
                            <p>
                                Each replica has its own machine, made by one command. Its code is plain JavaScript on
                                Node.js with no packages to install, and its 104 tests run with one command. What it knows of
                                you is encrypted with AES-256-GCM, and the key that opens it is made in your browser. The
                                model can be any chat-completions service, reached through the gateway like every other
                                outside call.
                            </p>
                            <a href={CODE_URL}>Read the code on GitHub</a>
                        </article>
                        <article>
                            <h3>Phala, for the app’s vault</h3>
                            <p>
                                The Playdeck app, the earlier product, keeps the key to its memory in a vault on Phala Cloud.
                                The chip, Intel TDX, keeps the vault’s memory closed to the cloud host and to us, and signs a
                                statement of which code is inside. The replica does not use the vault: its memory is locked
                                with your own key.
                            </p>
                            <Link href="/#vault">How the vault uses Phala</Link>
                        </article>
                    </div>
                    <div className="prose prose--after">
                        <p>
                            The app is where rules, lessons and briefs are live. Its engine is Pydantic AI, an open-source
                            agent framework that is typed and not tied to any one model. Mem0, also open source, decides what
                            is worth keeping, and each fact is encrypted with AES-256-GCM under a key of your own, locked by
                            the vault so that only the vault can open it. The app’s server can still ask the vault to open
                            that memory when it is needed. To save machine time the vault is off between demos until 8
                            December.
                        </p>
                    </div>
                    <p className="split-note">Playdeck is an independent project. It is not affiliated with Phala or Google.</p>
                </div>
            </section>

            <section className="container split" id="standing">
                <div className="split-head">
                    <h2>Where it stands</h2>
                    <p>
                        What runs today. What is written but not yet live is under <a href="#next">What comes next</a>.
                    </p>
                </div>
                <div>
                    <dl className="standing">
                        <div>
                            <dt>
                                <State value="Live" />
                                <span>{STATE_MEANING.Live}</span>
                            </dt>
                            <dd>
                                <ul>
                                    {LIVE.map((name) => (
                                        <li key={name}>{name}</li>
                                    ))}
                                </ul>
                            </dd>
                        </div>
                    </dl>
                    <p className="split-note">
                        The <Link href="/features">features page</Link> says what each part does.
                    </p>
                </div>
            </section>

            <section className="container split" id="next">
                <div className="split-head">
                    <h2>What comes next</h2>
                    <p>Written and tested, not yet run live. Each names the one step left.</p>
                </div>
                <FeatureRows items={NEXT_STEPS} />
            </section>

            <section className="container split">
                <div className="split-head">
                    <h2>Who is behind it</h2>
                </div>
                <div className="prose">
                    <p>
                        Playdeck is the work of one founder. The replica’s code was started on 25 November 2026, and it is
                        open on <a href={CODE_URL}>GitHub</a>.
                    </p>
                    <p>
                        Write to <a href="mailto:sahil@playdeck.co">sahil@playdeck.co</a>. The{' '}
                        <Link href="/contact">contact page</Link> says what is worth writing about.
                    </p>
                </div>
            </section>

            <Closing title={['See how the pieces fit,', 'drawn out.']} href="/how-it-works" label="How it works" />
        </PageShell>
    );
}
