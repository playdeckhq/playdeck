import Link from 'next/link';

import { pageMetadata } from '@/lib/metadata';

import { PageShell } from '../components/PageShell';

export const metadata = pageMetadata({
    title: 'Privacy at Playdeck',
    description:
        'What this website collects, and what the Playdeck app does with your data, including the Google data it reads when you connect your calendar, mail or Drive.',
    path: '/privacy',
});

export default function Privacy() {
    return (
        <PageShell
            title={['Privacy,', 'in two parts.']}
            lede="The first part covers this website. The second covers the Playdeck app at app.playdeck.co, including exactly what it does with the Google data you let it read."
        >
            <div className="container legal">
                <p className="legal-date">Last updated 21 November 2026</p>

                <section className="legal-part" id="website">
                    <h2>Part one: this website</h2>

                    <h3>What we collect</h3>
                    <p>
                        Nothing. The site has no accounts, no cookies, no analytics, and no sign-up or contact form. It keeps
                        nothing in your browser’s storage either.
                    </p>

                    <h3>Hosting</h3>
                    <p>
                        The site is a set of static files served by Cloudflare Pages. Like any host, Cloudflare logs the requests
                        it serves, which includes your IP address, the page you asked for and the time. We add no logging of our
                        own.
                    </p>

                    <h3>The agent checker</h3>
                    <p>
                        The checker on the home page reads Concordium’s public registry service. When the home page loads, your
                        browser asks that service for the newest registered agents. When you check an agent, your browser sends
                        the number or badge you typed to the same service.
                    </p>
                    <p>
                        Those requests go straight from your browser to Concordium and do not pass through us, so Concordium’s
                        service sees them the way any website sees a visitor.
                    </p>

                    <h3>The app preview</h3>
                    <p>
                        The preview of the app on this site runs entirely in your browser. The people and the data in it are
                        examples, and nothing you do in it is sent or stored.
                    </p>

                    <h3>Fonts and pictures</h3>
                    <p>Fonts and pictures are served from this site. No font service and no advertising network is contacted.</p>

                    <h3>Email</h3>
                    <p>
                        If you write to <a href="mailto:sahil@playdeck.co">sahil@playdeck.co</a>, we receive your address and
                        whatever you write, and we use them to answer you.
                    </p>
                </section>

                <section className="legal-part" id="app">
                    <h2>Part two: the Playdeck app</h2>
                    <p>
                        The app at app.playdeck.co gives you a persona: an assistant that works for you, with the apps you
                        connect, and asks you before it acts. It is in early access and runs on the Concordium test network.
                        Playdeck is run by its founder, Sahil Wasnik, who is the person responsible for your data; write to{' '}
                        <a href="mailto:sahil@playdeck.co">sahil@playdeck.co</a>.
                    </p>

                    <h3>Your account</h3>
                    <p>
                        You sign in with your Concordium wallet. We keep your wallet address, the name and short profile you
                        give your persona, the instructions and rules you write for it, and your conversations with it.
                    </p>

                    <h3 id="google">Google data</h3>
                    <p>
                        Connecting Google is optional, and you choose which parts to connect. Here is what the app may read or
                        do with each, and why.
                    </p>
                    <ul>
                        <li>
                            <strong>Your Google account’s email address and basic profile</strong>, to show which Google
                            account is connected.
                        </li>
                        <li>
                            <strong>Google Calendar: events on calendars you own, and your free and busy times.</strong> Your
                            persona reads your events to tell you what is on your day and to avoid proposing times that clash.
                            It creates an event on your calendar when you approve a meeting, or when a rule you set allows it
                            to, and sends the invitation to the guests. It deletes an event it created when you cancel that
                            meeting. It does not change sharing, settings or calendars you do not own.
                        </li>
                        <li>
                            <strong>Gmail, if you connect it:</strong> searching and reading messages you ask your persona
                            about, and sending a message after you approve it. It cannot delete mail or change labels.
                        </li>
                        <li>
                            <strong>Google Drive, if you connect it:</strong> only files the app creates for you, such as a
                            shared group brief. It cannot see the rest of your Drive.
                        </li>
                    </ul>

                    <h3>How Google data is used</h3>
                    <p>
                        Only to provide the features above, which you see and control in the app. To answer you, your persona
                        sends the part of your data it needs for that answer to the AI model our servers use. That model
                        service processes it to produce the answer and does not use it to train models. We do not use your
                        Google data to train or improve any AI model, we do not use it for advertising, we do not sell it, and
                        we do not use it to decide credit or lending.
                    </p>
                    <p>
                        No person at Playdeck reads your Google data, except where you ask us to (for example to look into a
                        problem you report), where it is needed for security, or where the law requires it.
                    </p>

                    <h3>What is stored, and where</h3>
                    <ul>
                        <li>
                            <strong>Google’s access and refresh tokens</strong>, encrypted with AES-256-GCM before they are
                            written to our database. Our server holds the key, so this protects copies of the database, not
                            against our own server. Moving the tokens into a sealed vault that we cannot read is planned and not
                            done yet.
                        </li>
                        <li>
                            <strong>Your conversations with your persona</strong>, including what it found in your calendar or
                            mail to answer you, so you can scroll back. The same applies to your Telegram chat with the persona
                            if you connect Telegram.
                        </li>
                        <li>
                            <strong>Facts your persona remembers about you</strong>, taken from your chats and from apps you
                            connect (for example your skills from GitHub or your role from LinkedIn). Each fact is encrypted
                            with AES-256-GCM under a key made for you alone before it is written to our database. Our server
                            holds the master key it is made from, so as with app tokens this protects copies of the database,
                            not against our own server; moving it into the sealed vault comes next. Your record shows a
                            fingerprint of each fact remembered or forgotten, never the fact. You can see every fact and
                            forget any of them in the app, under Memory.
                        </li>
                        <li>
                            <strong>Your record of actions</strong>: a short line for each thing your persona did or was refused,
                            such as the title of a meeting it booked (up to 80 characters) or the recipient and subject of a
                            mail it sent, and requests waiting for your approval with their details.
                        </li>
                        <li>
                            We do not keep a separate copy of your calendar, your mailbox or your files. They are read from
                            Google when needed. Our server logs record that an action ran and whether it worked, not the content
                            of your events or messages.
                        </li>
                    </ul>
                    <p>
                        Data is stored in a managed Postgres database in the European Union (Frankfurt) and processed on our
                        cloud hosting provider’s servers. These providers, and the AI model service, process data only to run
                        Playdeck for you.
                    </p>

                    <h3>Web search, public profiles and error reports</h3>
                    <ul>
                        <li>
                            <strong>Web search, by Parallel (parallel.ai).</strong> When you ask your persona to look something
                            up on the web or to read a link, the question and the links go to Parallel, which returns public
                            pages. Nothing from your calendar, mail or files is sent with them.
                        </li>
                        <li>
                            <strong>Public LinkedIn and X profiles, read by Apify.</strong> If you give your LinkedIn profile
                            link or your X handle, Apify reads that public profile and its recent posts for your persona.
                            Signing in with LinkedIn shares only your name and photo; posting is a separate permission you can
                            grant or leave off.
                        </li>
                        <li>
                            <strong>Error reports, by Sentry.</strong> When something breaks, the app and our server send Sentry
                            the error and where it happened: no request content, cookies, headers or account details. For a
                            quarter of visits, and for every visit that hits an error, Sentry also records a replay of the
                            screen with all text, inputs and pictures masked, so we can see where people get stuck without
                            seeing what they wrote. Reports are kept in Sentry’s European region (Frankfurt).
                        </li>
                    </ul>

                    <h3>Who else sees it</h3>
                    <ul>
                        <li>
                            <strong>Guests of a meeting you approve</strong> receive the invitation from Google, with the title,
                            time, place and description you approved.
                        </li>
                        <li>
                            <strong>Members of a group you join</strong> can see when you are busy (start and end times, not
                            what the events are) when they look for a time for the group. A group owner can turn this off.
                        </li>
                        <li>
                            <strong>Other people’s assistants</strong> that talk to your persona only see whether you are free
                            or busy, and only if you allow it. They never see what your events are.
                        </li>
                        <li>
                            <strong>On chain</strong>, which is public and cannot be edited, only identifiers and hashes are
                            written: that your persona belongs to your account, the hash of your record of actions, and an off
                            switch if you use one. The content of your calendar, your mail and your files never goes on chain.
                        </li>
                    </ul>

                    <h3>Your choices and deleting your data</h3>
                    <ul>
                        <li>
                            <strong>Disconnect</strong> Google in the app (Vault, Google, Disconnect). We delete the tokens and
                            ask Google to revoke them. You can also remove Playdeck at{' '}
                            <a href="https://myaccount.google.com/permissions">myaccount.google.com/permissions</a>.
                        </li>
                        <li>
                            <strong>Delete your account</strong> in the app (Settings, You, Delete account). We delete your
                            persona, your tokens (and revoke them at Google), your conversations, your record of actions and
                            your approvals. Messages you posted in other people’s groups stay in those groups without your
                            name. Hashes already on chain cannot be removed.
                        </li>
                        <li>
                            <strong>Export</strong> your data from the app, or write to{' '}
                            <a href="mailto:sahil@playdeck.co">sahil@playdeck.co</a> to ask for a copy or for deletion. We answer
                            within 30 days.
                        </li>
                    </ul>
                    <p>
                        We keep your data while your account exists. Your persona can also be stopped from your wallet with the{' '}
                        <Link href="/how-it-works#the-off-switch">off switch</Link>.
                    </p>

                    <h3>Security</h3>
                    <p>
                        All traffic is encrypted in transit (HTTPS). Tokens are encrypted at rest as described above. Database
                        rows are limited to their owner. Anything your persona would send or book for you waits for your
                        approval unless you set a rule that allows it.
                    </p>

                    <h3>Limited Use</h3>
                    <p>
                        Playdeck’s use and transfer to any other app of information received from Google APIs will adhere to
                        the{' '}
                        <a href="https://developers.google.com/terms/api-services-user-data-policy">
                            Google API Services User Data Policy
                        </a>
                        , including the Limited Use requirements.
                    </p>

                    <h3>Children</h3>
                    <p>Playdeck is not meant for anyone under 18, and we do not knowingly hold data about children.</p>

                    <h3>Changes</h3>
                    <p>
                        If we change how we use your data, we will update this page and its date first, and ask for your
                        consent in the app before any new use of your Google data.
                    </p>
                </section>

                <section className="legal-part">
                    <h2>Questions</h2>
                    <p>
                        Write to <a href="mailto:sahil@playdeck.co">sahil@playdeck.co</a>. The{' '}
                        <Link href="/security">security page</Link> says what you can check for yourself and what you would
                        still have to trust.
                    </p>
                </section>
            </div>
        </PageShell>
    );
}
