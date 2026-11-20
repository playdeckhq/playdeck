import { AppPreview } from './components/AppPreview';
import { APP_URL, STACK, STACK_ORDER, stackIn, type BuildState } from '../lib/product';
import { Bento } from './components/Bento';
import { Checker } from './components/Checker';
import { HeroDrift } from './components/HeroDrift';
import { Limits } from './components/Limits';
import { AppMark, Portrait, type AppId } from './components/Pictures';
import { SiteFooter } from './components/SiteFooter';
import { SiteNav } from './components/SiteNav';

// The apps the persona app has a connection written for. The status section below says how far they are.
const CONNECTIONS_IN_BUILD: { app: AppId; name: string }[] = [
    { app: 'gmail', name: 'Gmail' },
    { app: 'calendar', name: 'Google Calendar' },
    { app: 'drive', name: 'Google Drive' },
    { app: 'notion', name: 'Notion' },
    { app: 'github', name: 'GitHub' },
    { app: 'linkedin', name: 'LinkedIn' },
    { app: 'telegram', name: 'Telegram' },
];

const STEPS = [
    {
        title: 'Create your persona',
        body: 'Sign in with a Concordium wallet. Your account already has a verified identity behind it, so your persona is registered to a real, accountable person: you.',
    },
    {
        title: 'Connect your apps',
        body: 'Each connection shows exactly what the persona may read and do. The tokens go straight into the sealed vault. We never see them in the clear.',
    },
    {
        title: 'Let it work',
        body: 'Your persona handles the routine and asks before anything leaves your account. Every permission and every action leaves a receipt anchored on Concordium.',
    },
];

type PartState = 'Live below' | BuildState;

interface Part {
    part: string;
    code: string;
    does: string;
    state: PartState;
}

// The names are Phala's own. A row says Built only for what has run on Phala Cloud and passed its check.
const PHALA_PARTS: Part[] = [
    {
        part: 'Confidential machine',
        code: 'Phala Cloud, Intel TDX',
        does: 'The vault runs in a hardware-sealed machine. Its memory is closed to the cloud host, and to us. First run on 20 Nov; for now it is started for tests and demos.',
        state: 'Built',
    },
    {
        part: 'dstack',
        code: 'open-source runtime',
        does: 'Runs our code inside the sealed machine. The code is carried in the published compose file and the base image is pinned by its digest, so what runs is exactly what was published.',
        state: 'Built',
    },
    {
        part: 'Remote attestation',
        code: 'signed by the hardware',
        does: 'The hardware signs a statement of which code is inside. Our server checks it whenever the vault is up, and the app shows the result with the evidence so anyone can repeat it. Checking it in your own browser comes next.',
        state: 'Built',
    },
    {
        part: 'Keys born inside',
        code: 'dstack getKey',
        does: 'The key that locks your app tokens is derived inside the machine and never leaves it. That part is built. The tokens themselves, and the key that seals your memory, move into the vault next; until then they stay with our server, encrypted.',
        state: 'In build',
    },
    {
        part: 'Onchain KMS',
        code: 'on Base, behind a timelock',
        does: 'A contract decides which code may receive the keys. Its owner is a timelock, so the code cannot be swapped without days of public notice.',
        state: 'Designed',
    },
    {
        part: 'Private AI',
        code: 'Phala private inference',
        does: 'The model that reads your mail also runs in sealed hardware, so your words are not sent to a model provider in the clear.',
        state: 'Designed',
    },
];

// The names are Concordium's own, so a reader who knows the chain can find each one in its documentation.
const CONCORDIUM_PARTS: Part[] = [
    {
        part: 'Concordium ID',
        code: 'identity layer',
        does: 'On Concordium’s main network every account is opened with an identity that an identity provider has checked. So a persona always has an accountable owner, and we never hold a passport.',
        state: 'In build',
    },
    {
        part: 'Agent Registry',
        code: 'CIS-8004',
        does: 'Each persona is registered as an agent under its owner’s account, and carries the Verified by Concordium badge that any other agent can check.',
        state: 'Live below',
    },
    {
        part: 'Key Registry',
        code: 'CIS-8',
        does: 'Binds a key from another chain to the same owner. An agent that already lives on Ethereum, Base, Solana, Cosmos or Fetch.ai gets a verified human without moving.',
        state: 'Live below',
    },
    {
        part: 'Verify and Access',
        code: 'zero-knowledge proofs',
        does: 'The owner proves one fact, such as being over 18, and nothing else. No name and no birth date leave the wallet.',
        state: 'Designed',
    },
    {
        part: 'x402 payments',
        code: 'sponsored fees',
        does: 'A persona pays per request, inside the limit its owner set, and can be paid for a call at a price its owner set. A caller with no verified owner is refused before any money moves, and a sponsor covers the network fee.',
        state: 'In build',
    },
    {
        part: 'Receipts on chain',
        code: 'registered data',
        does: 'Every decision of the gate and every answer you give is hashed into a chain of receipts, and every hour the newest hash is written to Concordium. Nobody can edit the record quietly.',
        state: 'In build',
    },
    {
        part: 'Off switch',
        code: 'revoke from the wallet',
        does: 'Revoking a persona is one call from the owner’s own account. From then on every gate turns the persona away and it takes no calls: that part is built and was run on testnet. The vault obeying the revoke comes with the vault.',
        state: 'In build',
    },
];

const STATE_CLASS: Record<PartState, string> = {
    'Live below': 'part-state part-state--live',
    Live: 'part-state part-state--live',
    Built: 'part-state part-state--live',
    'In build': 'part-state part-state--build',
    Designed: 'part-state',
};

const OPEN_PARTS: Part[] = STACK_ORDER.map((id) => ({
    part: STACK[id].name,
    code: STACK[id].code,
    does: STACK[id].brief,
    state: STACK[id].state,
}));

const OTHER_CHAINS = ['Ethereum', 'Base', 'Solana', 'Cosmos', 'Fetch.ai'];

// The stack parts are filed into these groups by their own state, so each is changed in lib/product.ts alone.
const STATUS: { state: string; tone: string; holds: BuildState[]; items: string[] }[] = [
    {
        state: 'Live',
        tone: 'mint',
        holds: ['Live'],
        items: [
            'Agent checker on this page',
            'The app, its API and the gate on public addresses, backed by a hosted database',
            'Gate in front of a persona on a public address, checking every caller and writing each decision to the record',
            'Sign-in with a Concordium wallet: the wallet signs a message, the signature is checked against the account on chain, and that is the session. No password, no e-mail',
            'Two personas registered on Concordium testnet (agents 1258 and 1259), their keys bound in the Key Registry',
            'Two agents linked to their owner with one command: one with a Base Sepolia key (agent 1275), one with a Solana key (agent 1276)',
            'The receipt record anchored on Concordium testnet, hour by hour',
        ],
    },
    {
        state: 'In build',
        tone: 'sun',
        holds: ['Built', 'In build'],
        items: [
            'Talking to your persona: it answers, uses its tools, and what it does outside itself leaves a receipt. On the public address now, being checked there',
            'Connections to Google Calendar, Google Drive, Notion, GitHub, LinkedIn and Telegram: switched on at the app’s public address, first runs against real accounts under way. Gmail joins once Google has reviewed the app',
            'Web research through Parallel: the persona searches the open web and reads the links you send, and names its sources. Only the owner’s own persona can search',
            'Persona registration on Concordium from inside the app: it works with a test key, wallet approval of the registration comes next',
            'Receipts for every gate decision and every answer you give, anchored every hour: on the public address now, being checked there',
            'Finding any agent on Concordium by what its pinned card says: on the public address now, being checked there',
            'Paying a paid agent service with x402 on testnet, fee sponsored, inside the owner’s limit: on the public address now, being checked there',
            'Being paid for a call with x402 on testnet, straight to the owner’s account, fee sponsored: on the public address now, being checked there',
            'One-command link for agents on other chains: works for Ethereum-style and Solana keys on testnet with the owner’s key file, wallet approval comes next',
            'Off switch: one call from the owner’s account revokes a persona, and gates refuse it at once. Run on testnet with a test key',
            'Sealed vault on Phala Cloud: built, run in a confidential machine there on 20 Nov, its hardware proof checked. Started for tests and demos; the app keys are not in it yet',
            'The vault wiping what it holds when a persona is switched off: written, and it runs when the vault is up',
        ],
    },
    {
        state: 'Designed',
        tone: 'plain',
        holds: ['Designed'],
        items: ['Owner facts', 'Payments in a stablecoin, from a wallet inside the vault'],
    },
];

function Parts({ items }: { items: Part[] }) {
    return (
        <dl className="parts">
            {items.map((item) => (
                <div key={item.part}>
                    <dt>
                        {item.part}
                        <code>{item.code}</code>
                    </dt>
                    <dd>{item.does}</dd>
                    <dd className={STATE_CLASS[item.state]}>{item.state}</dd>
                </div>
            ))}
        </dl>
    );
}

export default function Home() {
    return (
        <>
            <a className="skip" href="#content">
                Skip to content
            </a>

            <SiteNav />

            <main id="content">
                <section className="hero">
                    <HeroDrift>
                        <span className="drift-up-left" style={{ left: 'max(28px, calc(50% - 610px))', top: '16%' }}>
                            <span className="float" style={{ rotate: '-8deg' }}>
                                <AppMark app="gmail" size={86} />
                            </span>
                            <em className="float-note">4 replies drafted</em>
                        </span>
                        <span className="drift-left" style={{ left: 'max(20px, calc(50% - 680px))', top: '48%' }}>
                            <span className="float float--face">
                                <Portrait who="clara" size={84} />
                            </span>
                            <em className="float-note">Intro agreed</em>
                        </span>
                        <span className="drift-down-left" style={{ left: 'max(40px, calc(50% - 560px))', top: '78%' }}>
                            <span className="float" style={{ rotate: '7deg' }}>
                                <AppMark app="calendar" size={76} />
                            </span>
                        </span>
                        <span className="drift-up-right" style={{ left: 'min(calc(100% - 116px), calc(50% + 510px))', top: '18%' }}>
                            <span className="float float--face">
                                <Portrait who="noah" size={88} />
                            </span>
                            <em className="float-note float-note--left">1:1 moved to Thursday</em>
                        </span>
                        <span className="drift-right" style={{ left: 'min(calc(100% - 104px), calc(50% + 600px))', top: '50%' }}>
                            <span className="float" style={{ rotate: '8deg' }}>
                                <AppMark app="drive" size={78} />
                            </span>
                        </span>
                        <span className="drift-down-right" style={{ left: 'min(calc(100% - 120px), calc(50% + 480px))', top: '78%' }}>
                            <span className="float" style={{ rotate: '-6deg' }}>
                                <AppMark app="telegram" size={72} />
                            </span>
                            <em className="float-note float-note--left">Ask from your phone</em>
                        </span>
                    </HeroDrift>

                    <div className="hero-copy">
                        <h1 className="hero-title">
                            <span className="hero-title-serif">A digital you,</span>
                            <span className="hero-title-sans">sealed from us.</span>
                        </h1>
                        <p className="hero-sub">
                            Playdeck builds a digital you from your mail, your calendar and the people you know. It drafts the
                            replies, books the meetings and asks before anything important. Its vault is built to run sealed
                            in hardware on Phala Cloud, so that not even we can read it, and Concordium proves a real,
                            accountable person stands behind it.
                        </p>
                        <div className="hero-cta">
                            <a className="button button--dark" href={APP_URL}>
                                Open the app
                            </a>
                            <a className="button button--line" href="#idea">
                                See what it does
                            </a>
                        </div>
                        <div className="hero-cta hero-cta--note">
                            <span className="live">Live on Concordium testnet. The vault is built and proven on Phala Cloud. Sign in with your wallet.</span>
                        </div>
                        <p className="hero-for" id="connections">
                            Connections in build
                        </p>
                        <div className="marquee">
                            <ul className="pills marquee-track" aria-labelledby="connections">
                                {CONNECTIONS_IN_BUILD.map((item) => (
                                    <li key={item.app}>
                                        <img src={`/apps/${item.app}.svg`} alt="" width={16} height={16} />
                                        {item.name}
                                    </li>
                                ))}
                            </ul>
                            {/* A second copy makes the loop seamless; screen readers get the list once. */}
                            <ul className="pills marquee-track" aria-hidden="true">
                                {CONNECTIONS_IN_BUILD.map((item) => (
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

                <section className="section section--preview" id="app">
                    <div className="container container--wide">
                        <h2>
                            <span>Everything your persona does,</span>
                            <span className="serif">in one place.</span>
                        </h2>
                        <p className="lede">
                            Pick a page and try it: approve a reply, book a meeting, switch an app off. Nothing is sent anywhere. The real
                            thing is one click away: <a href={APP_URL}>open the app</a> and sign in with your Concordium wallet.
                        </p>
                        <AppPreview />
                        <p className="fineprint">
                            A working preview of the app we are building. The people and data are examples, and nothing you do in it is
                            sent or stored.
                        </p>
                    </div>
                </section>

                <section className="section" id="how">
                    <div className="container">
                        <h2>
                            <span>Three steps</span>
                            <span className="serif">to a persona you can check.</span>
                        </h2>
                        <ol className="steps">
                            {STEPS.map((step, index) => (
                                <li key={step.title}>
                                    <span className="step-number" aria-hidden="true">
                                        {index + 1}
                                    </span>
                                    <h3>{step.title}</h3>
                                    <p>{step.body}</p>
                                </li>
                            ))}
                        </ol>
                    </div>
                </section>

                <section className="section" id="proof">
                    <div className="container container--wide proof-pair">
                        <div className="proof proof--light" id="phala">
                            <h2>
                                <span>Phala seals what the persona holds,</span>
                                <span className="serif">so that we cannot read it.</span>
                            </h2>
                            <p className="lede">
                                A confidential machine on Phala Cloud holds the vault. The hardware keeps what is inside
                                closed to the cloud host and to us, and it proves to you which code is inside.
                            </p>
                            <p className="proof-note">
                                The vault is built, and it has run on Phala Cloud with a hardware proof that checks out.
                                For now it is started for tests and demos. Your app keys, your rules and the persona
                                itself move into it next.
                            </p>
                            <Parts items={PHALA_PARTS} />
                        </div>
                        <div className="proof" id="concordium">
                            <h2>
                                <span>Concordium proves who is behind it,</span>
                                <span className="serif">and what was agreed.</span>
                            </h2>
                            <p className="lede">
                                The sealed vault proves which code is running. Concordium proves who stands behind a persona
                                and what it was allowed to do. These are the parts of Concordium the product is built on.
                            </p>
                            <p className="chains">
                                It is not only for our personas. The same proof reaches agents that already live on
                                {OTHER_CHAINS.map((chain) => (
                                    <span key={chain}>{chain}</span>
                                ))}
                            </p>
                            <Parts items={CONCORDIUM_PARTS} />
                        </div>
                        <div className="proof proof--plain" id="open">
                            <h2>
                                <span>Open source inside,</span>
                                <span className="serif">open standards outside.</span>
                            </h2>
                            <p className="lede">
                                The persona’s engine and its memory are open-source projects that anyone can read, and it
                                speaks to other agents in the standards they already use. A verified human behind it, a sealed
                                vault under it, payable over x402.
                            </p>
                            <p className="proof-note">
                                Each row says how far along it is, and the{' '}
                                <a href="/how-it-works#the-whole-stack">stack diagram</a> shows how the parts fit.
                            </p>
                            <Parts items={OPEN_PARTS} />
                        </div>
                    </div>
                    <div className="container">
                        <h3 className="try">
                            See it work. This reads Concordium&apos;s Agent Registry and Key Registry on testnet, live.
                        </h3>
                        <div className="panel" id="check">
                            <Checker />
                        </div>
                        <p className="fineprint">
                            This reads the registry. It does not prove that whoever showed you a badge controls its key. That takes a
                            signature on the request, which the gate we are building adds.
                        </p>
                    </div>
                </section>

                <section className="section" id="limits">
                    <div className="container">
                        <h2>
                            <span>What you can check,</span>
                            <span className="serif">and what you still have to trust.</span>
                        </h2>
                        <Limits />
                    </div>
                </section>

                <section className="section" id="status">
                    <div className="container">
                        <h2>
                            <span>Where we are,</span>
                            <span className="serif">without the gloss.</span>
                        </h2>
                        <div className="status">
                            {STATUS.map((group) => (
                                <div key={group.state} className="status-group">
                                    <span className={`tag tag--${group.tone}`}>{group.state}</span>
                                    <ul>
                                        {[...group.items, ...stackIn(group.holds).map((part) => part.status)].map((item) => (
                                            <li key={item}>{item}</li>
                                        ))}
                                    </ul>
                                </div>
                            ))}
                        </div>
                    </div>
                </section>

                <section className="final">
                    <h2>
                        <span>A persona you can check,</span>
                        <span className="serif">not one you have to trust.</span>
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
