import Link from 'next/link';

import { BODY_PARTS, FIRST_AGENT_URL } from '@/lib/agent-body';
import { pageMetadata } from '@/lib/metadata';
import { FEATURE_GROUPS, STATE_MEANING, type Feature } from '@/lib/product';

import { Closing } from '../components/Closing';
import { FeatureRows } from '../components/Features';
import { PageShell } from '../components/PageShell';
import { State } from '../components/State';

export const metadata = pageMetadata({
    title: 'About Playdeck',
    description:
        'Playdeck gives you an agent of your own that works by your rules, with a verified owner on Concordium. What it is, why it is built this way, what it runs on, where it honestly stands, who is behind it and what comes next.',
    path: '/about',
});

const ORDINARY = [
    'Your app token sits in the company’s database, where the company can read it and use it',
    'Its code can change at any time, and you would not know',
    'Logs and backups hold more copies',
    'All you get in return is a promise in a privacy policy',
];

const BY_DESIGN = [
    'Its rules sit outside the model, in plain code, so text hidden in an email cannot change them',
    'Who stands behind it is proved on Concordium, and anyone can check that without asking us',
    'The key to what it knows of you is locked by a vault on Phala, so only the vault can open it',
    'Every decision and every act leaves a receipt that carries the hash of the one before it, anchored on Concordium',
    'One call from your own Concordium account switches it off',
];

// Read from the same lists as the features page, so a part's state is changed in one place and this page follows.
const ALL_PARTS: Feature[] = [
    ...BODY_PARTS.map((part) => ({ ...part, does: part.step === undefined ? part.does : `${part.does} ${part.step}` })),
    ...FEATURE_GROUPS.flatMap((group) => group.items),
];
const LIVE = ALL_PARTS.filter((part) => part.state === 'Live').map((part) => part.name);
const NEXT_STEPS = ALL_PARTS.filter((part) => part.state === 'In build');

export default function About() {
    return (
        <PageShell
            current="about"
            title={['About Playdeck,', 'and where it honestly stands.']}
            lede="Playdeck gives you an agent of your own that works by your rules, with a verified owner on Concordium. It learns from what you say and from every draft you change, and it asks before it does what you have not allowed."
        >
            <section className="container split">
                <div className="split-head">
                    <h2>What it is</h2>
                </div>
                <div>
                    <div className="prose">
                        <p>
                            Your agent gets a name and a public page, a mail address and a Linux computer of its own, and
                            runs the tasks you schedule. Who stands behind it is proved on Concordium, and that proof decides
                            what it may do: a verified owner opens the first parts, and a fact proved, such as being an
                            adult, opens more, such as sending mail and the open web.
                        </p>
                        <p>
                            You set the rules. For each kind of act, such as sending mail, posting, paying or changing your
                            calendar, you choose whether it asks you first or never does it. A request that commits you
                            waits for your yes, and you can edit a draft before you approve it. The check runs in the
                            server, outside the model.
                        </p>
                        <p>
                            It remembers facts about you from your chats and the apps you connect, each with its source.
                            You can read every one, correct it and forget it in the app.
                        </p>
                        <p>
                            You sign in with your Concordium wallet, a passkey or Google. There is no password that we could
                            reset or leak.
                        </p>
                    </div>
                    <p className="split-note">
                        The first agent, <a href={FIRST_AGENT_URL}>alex.playdeck.co</a>, runs today. Its owner is a test
                        account of ours.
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
                            <h3>With your agent</h3>
                            <ul>
                                {BY_DESIGN.map((item) => (
                                    <li key={item}>{item}</li>
                                ))}
                            </ul>
                        </div>
                    </div>
                    <p className="split-note">
                        All five run today. The <Link href="/security">security page</Link> says who holds which key and
                        what you still have to trust.
                    </p>
                </div>
            </section>

            <section className="container split" id="stack">
                <div className="split-head">
                    <h2>What it runs on</h2>
                    <p>Concordium for who stands behind it, and a vault on Phala for its keys.</p>
                </div>
                <div>
                    <div className="stand">
                        <article>
                            <h3>Concordium, for its owner</h3>
                            <p>
                                Your agent is registered in Concordium’s Agent Registry (CIS-8004) under your account, and
                                its key is bound to that account in the Key Registry (CIS-8). On Concordium’s main network
                                every account is opened with an identity that an identity provider has checked. Today it runs
                                on testnet, where identities are test identities.
                            </p>
                            <Link href="/how-it-works#the-gate">How a caller is checked</Link>
                        </article>
                        <article>
                            <h3>Phala, for the app’s vault</h3>
                            <p>
                                The Playdeck app keeps the key to its memory in a vault on Phala Cloud.
                                The chip, Intel TDX, keeps the vault’s memory closed to the cloud host and to us, and signs a
                                statement of which code is inside.
                            </p>
                            <Link href="/#vault">How the vault uses Phala</Link>
                        </article>
                    </div>
                    <div className="prose prose--after">
                        <p>
                            The agent’s engine is Pydantic AI, an open-source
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
                    <p>Playdeck is the work of one founder.</p>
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
