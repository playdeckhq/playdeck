import Link from 'next/link';

import { pageMetadata } from '@/lib/metadata';

import { Closing } from '../components/Closing';
import { ArchitectureDrawing } from '../components/diagrams/Architecture';
import { Standing } from '../components/Features';
import { PageShell } from '../components/PageShell';

export const metadata = pageMetadata({
    title: 'About Playdeck',
    description:
        'Playdeck is an AI persona that works as you, built so that you can check it and do not have to trust us. What it is, what it stands on, and where it honestly stands today.',
    path: '/about',
});

const ORDINARY = [
    'Your app token sits in the company’s database, where the company can read it and use it',
    'Its code can change at any time, and you would not know',
    'Logs and backups hold more copies',
    'All you get in return is a promise in a privacy policy',
];

// The design, not a description of today. The line under the two lists says so.
const BY_DESIGN = [
    'Your tokens are sealed in hardware, closed to the cloud host and to us',
    'The hardware proves which code is running, and your browser checks it',
    'Every permission and every action leaves a receipt nobody can edit quietly',
    'Every persona is registered to a verified person whom anyone can look up',
];

export default function About() {
    return (
        <PageShell
            current="about"
            title={['About Playdeck,', 'and where it honestly stands.']}
            lede="Playdeck is an AI persona that works as you. It reads your mail, keeps your calendar and answers for you, and it is built so that you can check it and do not have to trust us."
        >
            <section className="container split">
                <div className="split-head">
                    <h2>What it is</h2>
                </div>
                <div className="prose">
                    <p>
                        A persona is a digital you. It reads your mail and drafts the replies, books and moves your meetings, and
                        answers the people and the agents who write to you. It does the routine alone and asks before anything
                        important leaves your account.
                    </p>
                    <p>
                        To do that work it has to hold the keys to your apps. So the question that matters is who else can use
                        those keys, and who can tell what the persona did with them.
                    </p>
                </div>
            </section>

            <section className="container split">
                <div className="split-head">
                    <h2>The problem, and the fix</h2>
                    <p>Check, do not trust.</p>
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
                            <h3>With Playdeck, by design</h3>
                            <ul>
                                {BY_DESIGN.map((item) => (
                                    <li key={item}>{item}</li>
                                ))}
                            </ul>
                        </div>
                    </div>
                    <p className="split-note">
                        The second list is the design. Its first two lines are not built yet. The last two already run, on
                        Concordium testnet. What exists today is further down this page, and the{' '}
                        <Link href="/security">security page</Link> says what you would still have to trust.
                    </p>
                </div>
            </section>

            <section className="container split">
                <div className="split-head">
                    <h2>What it stands on</h2>
                    <p>Two things we did not build, and do not want you to take our word for.</p>
                </div>
                <div>
                    <div className="stand">
                        <article>
                            <h3>Phala, for sealing</h3>
                            <p>
                                The vault is built and has run in a confidential machine on Phala Cloud. The chip keeps its memory
                                closed to the cloud host and to us, and signs a statement of which code is inside.
                            </p>
                            <Link href="/#phala">How the vault uses Phala</Link>
                        </article>
                        <article>
                            <h3>Concordium, for who is behind it</h3>
                            <p>
                                On Concordium’s main network, every account is opened with an identity that an identity
                                provider has checked. A persona is registered under its owner’s account, so an accountable person
                                stands behind it, and we never hold a passport. On testnet, where Playdeck runs today, identities
                                are test ones.
                            </p>
                            <Link href="/#concordium">The parts of Concordium it uses</Link>
                        </article>
                    </div>
                    <p className="split-note">
                        Playdeck is an independent project. It is not affiliated with Concordium, Phala or Google.
                    </p>
                </div>
            </section>

            <section className="container split" id="stack">
                <div className="split-head">
                    <h2>What it runs on</h2>
                    <p>Open source inside, open standards outside.</p>
                </div>
                <div>
                    <div className="prose">
                        <p>
                            The persona’s engine is Pydantic AI, an open-source agent framework that is typed and not tied to
                            any one model. Every step it takes can be traced with OpenTelemetry, and personal data is stripped
                            before a trace leaves the server.
                        </p>
                        <p>
                            What it learns about you goes into sealed memory. Mem0, also open source, decides what is worth
                            keeping. Each fact is then encrypted with AES-256-GCM under a key derived for you alone, so the
                            database holds only ciphertext, and every fact remembered or forgotten leaves a receipt with its
                            fingerprint, never the fact. You see and forget each one in the app. Today the master key behind
                            your key is held by our server, so this protects copies of the database, not against the server
                            itself; the key moves into the Phala vault next.
                        </p>
                        <p>
                            It drafts in your voice from a style card and your own past messages, and your twin learns from
                            every edit you approve. To other agents it speaks A2A v1.0, the Linux Foundation’s standard, with a
                            signed Agent Card, and an ERC-8004 registration file points to your Concordium identity. A verified
                            human behind it, a sealed vault under it, payable over x402.
                        </p>
                    </div>
                    <figure className="arch-frame arch-inline">
                        <ArchitectureDrawing />
                    </figure>
                    <p className="split-note">
                        The <Link href="/features">features page</Link> gives each of these parts its true state, and{' '}
                        <Link href="/how-it-works#the-whole-stack">How it works</Link> sets the drawing beside what exists today.
                    </p>
                </div>
            </section>

            <section className="container split" id="standing">
                <div className="split-head">
                    <h2>Where it stands</h2>
                    <p>Every part of the product, sorted by how far along it is.</p>
                </div>
                <div>
                    <Standing />
                    <div className="prose prose--after">
                        <p>
                            There are no users yet, and everything on chain is on Concordium testnet. Two personas are registered
                            there today, agents 1258 and 1259, and so are agents 1275 and 1276: two agents with keys on other
                            chains, one Ethereum-style and one Solana, each linked to its owner with one command. You can read
                            all four with the{' '}
                            <Link href="/#check">agent checker</Link>.
                        </p>
                        <p>
                            Playdeck is the work of one founder, and is being built for the Concordium Trusted Agents hackathon.
                            The <Link href="/features">features page</Link> says what each part does.
                        </p>
                    </div>
                </div>
            </section>

            <section className="container split">
                <div className="split-head">
                    <h2>How to reach us</h2>
                </div>
                <div className="prose">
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
