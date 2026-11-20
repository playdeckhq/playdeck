import Link from 'next/link';

import { pageMetadata } from '@/lib/metadata';

import { PageShell } from '../components/PageShell';

export const metadata = pageMetadata({
    title: 'Terms for Playdeck',
    description:
        'The terms for this website and for the Playdeck app: early access, free, on testnet, you approve what your persona does, and nothing here comes with a warranty.',
    path: '/terms',
});

export default function Terms() {
    return (
        <PageShell
            title={['Terms,', 'for the site and the app.']}
            lede="These terms cover this website and the Playdeck app at app.playdeck.co. The app is in early access, free, and runs on the Concordium test network."
        >
            <div className="container legal legal--flat">
                <p className="legal-date">Last updated 20 November 2026</p>

                <section className="legal-part">
                    <h2>What this site is</h2>
                    <p>
                        This site describes Playdeck, a product that is still being built. It is here to inform. It offers no
                        service, opens no account and sells nothing.
                    </p>

                    <h2>A working preview</h2>
                    <p>
                        The app shown on the home page is a preview. The people and the data in it are examples, and nothing you
                        do in it is sent or stored. It shows what the product is meant to do. It does not do it.
                    </p>

                    <h2>The Playdeck app</h2>
                    <p>
                        The app at app.playdeck.co gives you a persona that works with the apps you connect. It is in early
                        access and free. Features may change or stop, and the app may be unavailable at times.
                    </p>
                    <p>
                        Your persona acts for you. Anything it would send, book or pay waits for your approval unless you set a
                        rule that allows it, and you are responsible for what you approve and for the rules you set. Read what
                        it proposes before you approve it: an AI model can be wrong.
                    </p>
                    <p>
                        Your accounts stay yours. Connecting Google, Notion, GitHub, LinkedIn or Telegram gives your persona
                        only the access you grant on their screen, and you can take it back at any time from the app or from
                        that service. The <Link href="/privacy#app">privacy page</Link> says exactly what is read and kept.
                    </p>
                    <p>
                        Do not use Playdeck to send spam, to mislead people about who they are dealing with, to break the law
                        or anyone else’s terms, or to try to get into data that is not yours. We may stop a persona or an
                        account that does.
                    </p>

                    <h2>Testnet only</h2>
                    <p>
                        Everything this site shows on chain is on Concordium testnet. Testnet tokens have no value. Nothing here
                        is an offer to sell anything, and nothing here is advice about money.
                    </p>

                    <h2>The agent checker</h2>
                    <p>
                        The checker reads public data from Concordium’s registry service and shows it as it is. A result is
                        information, not a guarantee about an agent or about the person behind it. It reads the registry, and
                        does not prove that whoever showed you a badge controls its key.
                    </p>

                    <h2>How far along things are</h2>
                    <p>
                        Each part of the product is marked Live, Built, In build or Designed. Those words describe the day they
                        were written. They are not a promise that a part will be finished, or when. The{' '}
                        <Link href="/features">features page</Link> lists every part.
                    </p>

                    <h2>No warranty</h2>
                    <p>
                        The site and the app are provided as they are, without a warranty of any kind. They may change, be
                        wrong in places or go offline without notice. To the extent the law allows, we accept no liability for
                        loss that comes from relying on them, or from what your persona does with your approval or under your
                        rules.
                    </p>

                    <h2>Other people’s names and logos</h2>
                    <p>
                        Concordium, Phala, Google, Gmail and the other names and logos on this site belong to their owners. They
                        are shown only to say what a persona can connect to, or what the product is built on. Playdeck is an
                        independent project. It is not affiliated with any of them, and none of them endorses it.
                    </p>

                    <h2>Your privacy</h2>
                    <p>
                        The <Link href="/privacy">privacy page</Link> says what this website does with your data, which is almost
                        nothing, and what the app does with the data you connect.
                    </p>

                    <h2>Changes and questions</h2>
                    <p>
                        If these terms change, this page changes, and the date at the top with it. Questions go to{' '}
                        <a href="mailto:sahil@playdeck.co">sahil@playdeck.co</a>.
                    </p>
                </section>
            </div>
        </PageShell>
    );
}
