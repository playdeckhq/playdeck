import type { ReactNode } from 'react';

import { ReplicaPreview } from './components/ReplicaPreview';
import { FIRST_AGENT_URL } from '../lib/agent-body';
import { APP_URL, PROOF_URL } from '../lib/product';
import { CODE_URL, DEMO_URL } from '../lib/replica-features';
import { Bento } from './components/Bento';
import { HeroDrift } from './components/HeroDrift';
import { MovedAnchors } from './components/MovedAnchors';
import { Asks } from './components/panels/Asks';
import { Awake } from './components/panels/Awake';
import { EveryAgent } from './components/panels/EveryAgent';
import { FamilyDinner } from './components/panels/FamilyDinner';
import { GoogleData } from './components/panels/GoogleData';
import { Knows } from './components/panels/Knows';
import { OtherReplicas } from './components/panels/OtherReplicas';
import { Proof } from './components/panels/Proof';
import { Receipts } from './components/panels/Receipts';
import { Rules } from './components/panels/Rules';
import { Runs } from './components/panels/Runs';
import { SavePoints } from './components/panels/SavePoints';
import { Suggests } from './components/panels/Suggests';
import { Trust } from './components/panels/Trust';
import { Vault } from './components/panels/Vault';
import { Title } from './components/Parts';
import { AppMark, Portrait, type AppId } from './components/Pictures';
import { SiteFooter } from './components/SiteFooter';
import { SiteNav } from './components/SiteNav';

// The apps a stranger can connect at the app's public address today. Gmail is left out: it opens to every account
// only after Google's review (features page, "Mail").
const CONNECTIONS: { app: AppId; name: string }[] = [
    { app: 'github', name: 'GitHub' },
    { app: 'notion', name: 'Notion' },
    { app: 'drive', name: 'Google Drive' },
    { app: 'calendar', name: 'Google Calendar' },
    { app: 'linkedin', name: 'LinkedIn' },
    { app: 'telegram', name: 'Telegram' },
];

/** One panel of colour: a short headline beside one working thing. */
function Panel({ id, tone, title, text, children }: { id?: string; tone: string; title: string; text: string; children: ReactNode }) {
    return (
        <article className={`pn pn--${tone}`} id={id}>
            <div className="pn-copy">
                <h3>{title}</h3>
                <p>{text}</p>
            </div>
            <div className="pn-thing">{children}</div>
        </article>
    );
}

export default function Home() {
    return (
        <>
            <a className="skip" href="#content">
                Skip to content
            </a>

            <MovedAnchors />
            <SiteNav />

            <main id="content">
                <section className="hero">
                    <HeroDrift>
                        <span className="drift-up-left" style={{ left: 'max(28px, calc(50% - 610px))', top: '16%' }}>
                            <span className="float" style={{ rotate: '-8deg' }}>
                                <AppMark app="github" size={86} />
                            </span>
                            <em className="float-note">Two issues need you</em>
                        </span>
                        <span className="drift-left" style={{ left: 'max(20px, calc(50% - 680px))', top: '48%' }}>
                            <span className="float float--face">
                                <Portrait who="clara" size={84} />
                            </span>
                            <em className="float-note">Verified on Concordium</em>
                        </span>
                        <span className="drift-down-left" style={{ left: 'max(40px, calc(50% - 560px))', top: '78%' }}>
                            <span className="float" style={{ rotate: '7deg' }}>
                                <AppMark app="notion" size={76} />
                            </span>
                        </span>
                        <span className="drift-up-right" style={{ left: 'min(calc(100% - 116px), calc(50% + 510px))', top: '18%' }}>
                            <span className="float float--face">
                                <Portrait who="noah" size={88} />
                            </span>
                            <em className="float-note float-note--left">Draft ready</em>
                        </span>
                        <span className="drift-right" style={{ left: 'min(calc(100% - 104px), calc(50% + 600px))', top: '50%' }}>
                            <span className="float" style={{ rotate: '8deg' }}>
                                <AppMark app="drive" size={78} />
                            </span>
                        </span>
                        <span className="drift-down-right" style={{ left: 'min(calc(100% - 120px), calc(50% + 480px))', top: '68%' }}>
                            <span className="float" style={{ rotate: '-6deg' }}>
                                <AppMark app="telegram" size={72} />
                            </span>
                            <em className="float-note float-note--left">Approve from your phone</em>
                        </span>
                    </HeroDrift>

                    <div className="hero-copy">
                        <h1 className="hero-title">
                            <span className="hero-title-serif">An agent of your own,</span>
                            <span className="hero-title-sans">with a real person behind it.</span>
                        </h1>
                        <p className="hero-sub">
                            It gets its own page, mail address, computer and chat channels, and works by your rules.
                            Who stands behind it is proved on Concordium, and that proof decides what it may do.
                            One transaction switches it off.
                        </p>
                        <div className="hero-cta">
                            <a className="button button--dark" href={APP_URL}>
                                Open the app
                            </a>
                            <a className="button button--line" href="#body">
                                See what it gets
                            </a>
                        </div>
                        <div className="hero-live">
                            <p className="hero-live-pill">
                                <span className="live">Live on Concordium&apos;s test network: agent 1259 has a verified owner.</span>
                                <a href={PROOF_URL}>Check it</a>
                            </p>
                            <p className="hero-live-row">
                                That agent has a page of its own:
                                <a href={FIRST_AGENT_URL}>alex.playdeck.co</a>
                            </p>
                            <p className="hero-live-row">
                                A replica also runs on its own Fly.io Sprite:
                                <a href={DEMO_URL}>Try the demo</a>
                                <a href={CODE_URL}>Read the code</a>
                            </p>
                        </div>
                        <p className="hero-for" id="connections">
                            Works with
                        </p>
                        <div className="marquee">
                            <ul className="pills marquee-track" aria-labelledby="connections">
                                {CONNECTIONS.map((item) => (
                                    <li key={item.app}>
                                        <img src={`/apps/${item.app}.svg`} alt="" width={16} height={16} />
                                        {item.name}
                                    </li>
                                ))}
                            </ul>
                            {/* A second copy makes the loop seamless; screen readers get the list once. */}
                            <ul className="pills marquee-track" aria-hidden="true">
                                {CONNECTIONS.map((item) => (
                                    <li key={item.app}>
                                        <img src={`/apps/${item.app}.svg`} alt="" width={16} height={16} />
                                        {item.name}
                                    </li>
                                ))}
                            </ul>
                        </div>
                    </div>
                </section>

                <section className="section section--tight" id="idea">
                    <div className="container container--wide">
                        <h2>
                            <span>The whole idea,</span>
                            <span className="serif">in four cards.</span>
                        </h2>
                        <Bento />
                    </div>
                </section>

                <section className="section" id="body">
                    <div className="container container--wide">
                        <Title lines={['What it may do', 'follows what you proved.']} />
                        <p className="lede">
                            An agent gets its own page, mailbox and computer only when a person stands behind it. That
                            proof is on Concordium, where anyone can check it, and the more you prove, the more the agent
                            may do. Press a level, or a part.
                        </p>
                        <div className="panels">
                            <div className="pn pn--proof">
                                <Proof />
                            </div>
                        </div>
                        <p className="fineprint">
                            One agent runs this way today: <a href={FIRST_AGENT_URL}>alex.playdeck.co</a>. Its page,
                            mailbox, computer and schedules are live. It was refused the three parts that need a proved
                            fact until its owner proved one on 4 Dec; mail out, the open web and the browser have run
                            for it since, and its wallet has not. Its owner is a test account of ours with a made-up
                            identity, so its steps were signed from a key file and the facts on its page are about no
                            real person; no owner has verified through the browser wallet yet. Every check behind it can be repeated
                            on <a href={PROOF_URL}>the proof page</a>, with no wallet and no account.
                        </p>
                    </div>
                </section>

                <section className="section section--preview" id="app">
                    <div className="container container--wide">
                        <Title lines={['It handles the routine,', 'and asks before anything leaves your account.']} />
                        <p className="lede">
                            These are the replica&apos;s own pages, with a made-up owner called Alex. Pick a page and try it:
                            approve a draft, change a rule, ask its past selves at family dinner. Nothing is sent anywhere.
                            The <a href={DEMO_URL}>live demo</a> on its Fly.io Sprite answers anything you type.
                        </p>
                        <ReplicaPreview />
                        <p className="fineprint">
                            The same pages a replica serves from its Sprite. Alex and the other people are made up, the
                            answers were recorded from the live demo, and nothing you do here is sent or stored.
                        </p>
                    </div>
                </section>

                <section className="section" id="replica">
                    <div className="container container--wide">
                        <Title lines={['A replica you control.', 'It works by your rules and learns from you.']} />
                        <div className="panels">
                            <Panel tone="lime" title="You set the rules." text="What it does alone, what waits for you and what it never does. Plain code checks each one, outside the model. Press one.">
                                <Rules />
                            </Panel>
                            <Panel tone="ink" title="It asks, and it learns." text="You read the exact words, change them or say no. Each change you make teaches it how you write.">
                                <Asks />
                            </Panel>
                            <Panel tone="sky" title="It knows you, with sources." text="Every fact keeps where it came from and who may hear it. What you said outweighs what an outsider wrote. Press a card.">
                                <Knows />
                            </Panel>
                            <Panel tone="peach" title="Awake while you sleep." text="One night of it. What your rules allow gets done, the rest waits for your morning.">
                                <Awake />
                            </Panel>
                            <Panel tone="lilac" title="It suggests its own rules." text="The same answer three times, and it offers to stop asking. Nothing changes until you accept.">
                                <Suggests />
                            </Panel>
                            <Panel tone="navy" title="A computer of its own." text="It runs on a Fly.io Sprite. The model writes, the gate decides, and the keys to your apps are never on the machine. Its memory opens with your passkey.">
                                <Runs />
                            </Panel>
                        </div>
                        <p className="fineprint">
                            Rules, lessons and briefs are live in the app. The replica is live on its own Fly.io Sprite with
                            its first owner: it reads the owner’s GitHub and public LinkedIn and X, answers on the web, and
                            saves itself before it acts.
                        </p>
                    </div>
                </section>

                <section className="section" id="computer">
                    <div className="container container--wide">
                        <Title lines={['It lives on a computer of its own,', 'so it can go back in time.']} />
                        <p className="lede">
                            Each replica gets its own Fly.io Sprite. Before it acts for you, it saves the whole computer, and
                            your passkey can take it back. Between jobs it can nap and cost nothing: a new issue on GitHub
                            wakes it.
                        </p>
                        <div className="panels">
                            <Panel tone="peach" title="Saved before it acts." text="Before anything it does for you, it saves its whole computer. Going back takes your passkey.">
                                <SavePoints />
                            </Panel>
                            <Panel tone="lilac" title="Family dinner." text="Its past selves answer the same question, each from what you had shared by then. The strangest way to check what it knows.">
                                <FamilyDinner />
                            </Panel>
                            <Panel tone="sky" title="Replicas meet replicas." text="Yours can ask someone else’s. Each one answers from what its owner shared, under its owner’s rules.">
                                <OtherReplicas />
                            </Panel>
                            <Panel tone="ink" title="In every agent you use." text="Your coding agents ask it about you over MCP. What they learn is only a proposal until you keep it.">
                                <EveryAgent />
                            </Panel>
                        </div>
                    </div>
                </section>

                <section className="section" id="receipts">
                    <div className="container container--wide">
                        <Title lines={['Every decision leaves a receipt', 'that you can check.']} />
                        <p className="lede">
                            What it did, what it asked and what it turned away. Each one carries the hash of the one before, so
                            nobody, including us, can rewrite one quietly. Try it below.
                        </p>
                        <div className="panels">
                            <div className="pn pn--grey">
                                <Receipts />
                            </div>
                        </div>
                    </div>
                </section>

                <section className="section" id="vault">
                    <div className="container container--wide">
                        <Title lines={['Its memory is locked with a key', 'that only you, or the vault on Phala, can open.']} />
                        <p className="lede">
                            On its Sprite, the replica locks its memory with a key made in your browser. In the app, the vault on
                            Phala holds the key: the hardware keeps it closed and proves which code is inside. Press any part of
                            the vault to see how far it is.
                        </p>
                        <div className="panels">
                            <div className="pn pn--forest">
                                <Vault />
                            </div>
                        </div>
                        <p className="fineprint">
                            To save machine time the vault is off between demos until 8 December. While it is off, the verify
                            page says so, and nothing sealed in it can be opened.
                        </p>
                    </div>
                </section>

                <section className="section" id="limits">
                    <div className="container container--wide">
                        <Title lines={['What you can check,', 'and what you still have to trust.']} />
                        <div className="panels">
                            <div className="pn pn--butter">
                                <Trust />
                            </div>
                        </div>
                        <p className="fineprint">
                            The replica’s code is public: <a href="https://github.com/0xSY3/playdeck-replica">read it</a>, or{' '}
                            <a href="https://playdeck-b6vx3.sprites.app/demo">try the demo</a> with a made-up person.
                        </p>
                    </div>
                </section>

                <section className="section" id="google">
                    <div className="container container--wide">
                        <Title lines={['Your Google account,', 'used only for what you ask.']} />
                        <p className="lede">
                            The Playdeck app at <a href={APP_URL}>app.playdeck.co</a> gives you an assistant that answers for you,
                            books meetings and works with the apps you connect, and asks before anything leaves your account.
                            Connecting Google is optional, and you choose which parts.
                        </p>
                        <div className="panels">
                            <Panel tone="grey" title="Why it asks for Google." text="Each permission is there for one job you can see in the app, and nothing reads your calendar or files unless you connect them.">
                                <GoogleData />
                            </Panel>
                        </div>
                    </div>
                </section>

                <section className="final">
                    <h2>
                        <span>An agent of your own,</span>
                        <span className="serif">with a real person behind it.</span>
                    </h2>
                    <a className="button button--dark" href={APP_URL}>
                        Open the app
                    </a>
                </section>
            </main>

            <SiteFooter />
        </>
    );
}
